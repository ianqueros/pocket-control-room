import asyncio
from datetime import timedelta
from typing import Annotated, Literal

import httpx
from pydantic import (
    AfterValidator,
    BaseModel,
    ConfigDict,
    Field,
    JsonValue,
    StringConstraints,
    TypeAdapter,
    field_validator,
)

from pocket.domain.checks import CheckDefinition, Evidence, ReportCheckDefinition
from pocket.domain.report_schedule import parse_schedule


def canonical_path(path: str) -> str:
    if any(part in ("", ".", "..") for part in path.partition("/")[2].split("/")):
        raise ValueError("expected a canonical deployed path")
    return path


type ManagedPath = Annotated[
    str,
    StringConstraints(
        max_length=512, pattern=r"^(~[A-Za-z_][A-Za-z0-9_.-]*\$?)?/[^\x00-\x1f\x7f]+$"
    ),
    AfterValidator(canonical_path),
]
type Host = Annotated[str, StringConstraints(max_length=128, pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$")]
type Digest = Annotated[str, StringConstraints(pattern=r"^[0-9a-f]{64}$")]


class ManagedModel(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)


class ExpectedFile(ManagedModel):
    sha256: Digest
    source: str = Field(max_length=512, pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*:[^\x00-\x1f\x7f]+$")

    @field_validator("source")
    @classmethod
    def canonical_source(cls, source: str) -> str:
        if any(part in ("", ".", "..") for part in source.partition(":")[2].split("/")):
            raise ValueError("expected a source namespace and a canonical repository path")
        return source


class ActualFile(ManagedModel):
    sha256: Digest
    size: int = Field(ge=0)
    mode: str = Field(pattern=r"^[0-7]{4}$")
    owner: int = Field(ge=0)
    mtime: int


class DriftFiles(ManagedModel):
    files: dict[ManagedPath, ActualFile | None] = Field(max_length=128)


type HostManifest = Annotated[dict[ManagedPath, ExpectedFile], Field(min_length=1, max_length=128)]
type Manifest = Annotated[dict[Host, HostManifest], Field(max_length=128)]
MANIFEST = TypeAdapter[Manifest](Manifest)
MAX_MANIFEST_BYTES = 256 * 1024


def sample_max_age(definition: CheckDefinition) -> timedelta:
    if isinstance(definition, ReportCheckDefinition):
        interval = parse_schedule(definition.report_schedule)
        assert isinstance(interval, timedelta)  # Drift reports require an interval schedule.
        return interval + timedelta(seconds=definition.report_grace_seconds)
    return definition.stale_after


async def fetch_manifest(client: httpx.AsyncClient, url: str, owner: str) -> Manifest:
    async with (
        asyncio.timeout(5),
        client.stream("GET", url, headers={"Tailscale-User-Login": owner}) as response,
    ):
        response.raise_for_status()
        body = bytearray()
        async for chunk in response.aiter_bytes():
            if len(body) + len(chunk) > MAX_MANIFEST_BYTES:
                raise httpx.DecodingError("Deployed files manifest is too large")
            body.extend(chunk)
    return MANIFEST.validate_json(body)


def compare(
    expected: HostManifest, sample: DriftFiles
) -> tuple[Literal["ok", "warn"], str, Evidence]:
    mismatches: list[JsonValue] = []
    for path in sorted(expected.keys() | sample.files.keys()):
        wanted = expected.get(path)
        actual = sample.files.get(path)
        expected_hash = wanted.sha256 if wanted else None
        actual_hash = actual.sha256 if actual else None
        if expected_hash == actual_hash:
            continue
        reason = "not in manifest" if wanted is None else "missing" if actual is None else "changed"
        mismatches.append(
            {
                "path": path,
                "reason": reason,
                "source": wanted.source if wanted else None,
                "expected_sha256": expected_hash,
                "actual_sha256": actual_hash,
                "actual": actual.model_dump(mode="json") if actual else None,
            }
        )
    evidence: Evidence = {"mismatches": mismatches}
    if mismatches:
        noun = "path" if len(mismatches) == 1 else "paths"
        return "warn", f"Deployed files differ at {len(mismatches)} {noun}", evidence
    noun = "file matches" if len(expected) == 1 else "files match"
    return "ok", f"{len(expected)} deployed {noun} the manifest", evidence
