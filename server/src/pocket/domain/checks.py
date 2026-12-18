import json
import re
from datetime import UTC, datetime, timedelta
from functools import cache
from ipaddress import ip_address
from pathlib import Path
from typing import Annotated, ClassVar, Literal, Self, cast, get_args
from urllib.parse import urlsplit

from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    JsonValue,
    SerializerFunctionWrapHandler,
    StringConstraints,
    TypeAdapter,
    ValidationError,
    ValidationInfo,
    field_serializer,
    field_validator,
    model_validator,
)

from pocket.domain.report_schedule import parse_schedule

type ProbeStatus = Literal["ok", "warn", "fail"]
type CheckStatus = ProbeStatus | Literal["stale", "probe-problem"]
type BoardStatus = CheckStatus | Literal["pending", "flapping"]
type Severity = Literal["low", "medium", "high"]
type Evidence = dict[str, JsonValue]
type CollectorRule = Literal[
    "disk",
    "memory",
    "load",
    "ssh-external",
    "ssh-failed",
    "users",
    "sockets",
    "firewall",
    "job-failures",
    "job-daily",
]

BOARD_STATUS_RANK: dict[BoardStatus, int] = {
    "ok": 0,
    "pending": 1,
    "warn": 2,
    "probe-problem": 3,
    "stale": 4,
    "fail": 5,
    "flapping": 6,
}
MAX_EVIDENCE_BYTES = 4096
MAX_COLLECTOR_BYTES = 128 * 1024
WORKER_CHECK_ID = "pocket-worker"
STALE_INTERVALS = 3
CHECK_TYPE_FIELD = "type"
CHECK_ID_PATTERN = r"^[a-z0-9]+(?:-[a-z0-9]+)*$"

type Target = Annotated[str, Field(min_length=1, max_length=2048)]


class ExpectedJSON(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    path: list[Annotated[str, StringConstraints(max_length=256)]] = Field(
        min_length=1, max_length=32
    )
    value: str = Field(max_length=4096)


class BaseCheckDefinition(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)

    id: str = Field(max_length=128, pattern=CHECK_ID_PATTERN)
    group: str = Field(min_length=1, max_length=128)
    name: str = Field(min_length=1, max_length=128)
    severity: Severity
    drift_host: str | None = Field(
        default=None, max_length=128, pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$"
    )

    @property
    def timed_alerts(self) -> bool:
        return False


def validate_target_text(value: str) -> None:
    if any(char.isspace() or ord(char) < 32 for char in value):
        raise ValueError("target must not contain whitespace or control characters")


class ProbeCheckDefinition(BaseCheckDefinition):
    target: Target
    interval_seconds: int = Field(gt=0, le=31_536_000)
    timeout_seconds: int = Field(gt=0, le=86_400)
    failures_to_fail: int = Field(default=2, ge=1, le=2_147_483_647)
    failure_duration_seconds: int | None = Field(default=None, gt=0, le=31_536_000)
    ages_when_missing: ClassVar[bool] = True

    @property
    def timed_alerts(self) -> bool:
        return self.drift_host is None

    @property
    def stale_after(self) -> timedelta:
        return timedelta(seconds=STALE_INTERVALS * self.interval_seconds)

    @field_validator("target")
    @classmethod
    def check_target_text(cls, value: str) -> str:
        validate_target_text(value)
        return value


class WorkerProbeDefinition(ProbeCheckDefinition):
    """A check which is scheduled and run by the worker."""

    drift_host: None = None
    canary_sensitive: ClassVar[bool] = True


class HttpCheckDefinition(WorkerProbeDefinition):
    type: Literal["http"] = "http"
    expected_statuses: list[Annotated[int, Field(ge=100, le=599)]] = Field(
        default_factory=lambda: [200], min_length=1, max_length=500
    )
    expected_text: str | None = Field(default=None, max_length=4096)
    expected_json: ExpectedJSON | None = None
    expected_json_array: bool = False

    @field_validator("target")
    @classmethod
    def check_http_target(cls, value: str) -> str:
        target = urlsplit(value)
        if (
            target.scheme not in {"http", "https"}
            or not target.hostname
            or target.username is not None
            or target.port == 0
            or target.fragment
        ):
            raise ValueError("HTTP target must be an HTTP(S) URL without credentials or a fragment")
        return value


class NetworkCheckDefinition(WorkerProbeDefinition):
    @field_validator("target")
    @classmethod
    def check_network_target(cls, value: str) -> str:
        target = urlsplit(f"//{value}")
        if (
            not target.hostname
            or not target.port
            or target.username is not None
            or target.path
            or target.query
            or target.fragment
        ):
            raise ValueError("network targets must be host:port")
        return value


class TlsCheckDefinition(NetworkCheckDefinition):
    type: Literal["tls"] = "tls"


class TcpCheckDefinition(NetworkCheckDefinition):
    type: Literal["tcp"] = "tcp"


class CollectorCheckDefinition(NetworkCheckDefinition):
    type: Literal["collector"] = "collector"
    ssh_user: str = Field(pattern=r"^[a-z_][a-z0-9_-]*$")
    ssh_host_key: str = Field(max_length=128, pattern=r"^ssh-ed25519 [A-Za-z0-9+/]{68}$")


class CollectorRuleDefinition(ProbeCheckDefinition):
    type: Literal["collector-rule"] = "collector-rule"
    rule: CollectorRule | None = None
    allowed_sockets: list[str] | None = None

    @model_validator(mode="after")
    def check_rule(self) -> Self:
        if (self.rule is None) == (self.drift_host is None):
            raise ValueError("derived checks need a collector rule or drift host")
        if (self.rule == "sockets") != (self.allowed_sockets is not None):
            raise ValueError("only the sockets rule needs a socket allowlist")
        if self.drift_host is not None and self.severity != "low":
            raise ValueError("drift checks must have low severity")
        return self


class WorkerHealthDefinition(ProbeCheckDefinition):
    type: Literal["worker"] = "worker"
    drift_host: None = None
    ages_when_missing: ClassVar[bool] = False


class CanaryCheckDefinition(WorkerProbeDefinition):
    type: Literal["canary"] = "canary"
    alternate_targets: list[Target] = Field(min_length=1, max_length=3)
    canary_sensitive: ClassVar[bool] = False

    @model_validator(mode="after")
    def check_canary_targets(self) -> Self:
        hosts = {self.canary_host(value) for value in [self.target, *self.alternate_targets]}
        if len(hosts) != 1 + len(self.alternate_targets):
            raise ValueError("the canary needs at least two distinct hostnames")
        return self

    @staticmethod
    def canary_host(value: str) -> str:
        validate_target_text(value)
        target = urlsplit(value)
        host = target.hostname
        if (
            target.scheme != "https"
            or not host
            or len(host) > 253
            or target.username is not None
            or target.port == 0
            or target.fragment
        ):
            raise ValueError("canary targets must be HTTPS URLs with hostnames and no credentials")
        host = host.rstrip(".")
        try:
            ip_address(host)
        except ValueError:
            return host
        raise ValueError("canary targets must use hostnames, not IP addresses")


class ReportCheckDefinition(BaseCheckDefinition):
    type: Literal["report"] = "report"
    report_host: str = Field(max_length=128, pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
    report_schedule: str = Field(max_length=256)
    report_grace_seconds: int = Field(ge=0, le=31_536_000)
    report_max_age_seconds: int | None = Field(default=None, gt=0, le=31_536_000)

    @field_validator("report_schedule")
    @classmethod
    def check_schedule(cls, value: str) -> str:
        parse_schedule(value)
        return value

    @model_validator(mode="after")
    def check_drift_host(self) -> Self:
        if self.drift_host is not None and (
            self.report_host != self.drift_host or self.severity != "low"
        ):
            raise ValueError("drift reports need the matching host and low severity")
        if self.drift_host is not None and not isinstance(
            parse_schedule(self.report_schedule), timedelta
        ):
            raise ValueError("drift reports require an interval schedule")
        return self


type CheckVariant = (
    HttpCheckDefinition
    | TlsCheckDefinition
    | TcpCheckDefinition
    | CollectorCheckDefinition
    | CollectorRuleDefinition
    | WorkerHealthDefinition
    | CanaryCheckDefinition
    | ReportCheckDefinition
)
type CheckDefinition = Annotated[CheckVariant, Field(discriminator=CHECK_TYPE_FIELD)]
CHECK_DEFINITION: TypeAdapter[CheckDefinition] = TypeAdapter(CheckDefinition)


@cache
def check_types(model: type[BaseCheckDefinition]) -> tuple[str, ...]:
    """Get the discriminator values for a class and its concrete variants."""
    return tuple(
        cast(str, variant.model_fields[CHECK_TYPE_FIELD].default)
        for variant in get_args(CheckVariant.__value__)
        if issubclass(variant, model)
    )


class RunSubmission(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)

    status: ProbeStatus
    summary: str = Field(min_length=1, max_length=1024, pattern=r"^[^\x00]+$")
    evidence: Evidence

    @field_validator("evidence")
    @classmethod
    def check_evidence(cls, value: Evidence, info: ValidationInfo) -> Evidence:
        entries: list[JsonValue] = [value]
        while entries:
            item = entries.pop()
            if isinstance(item, dict):
                entries.extend(item)
                entries.extend(item.values())
            elif isinstance(item, list):
                entries.extend(item)
            elif isinstance(item, str) and "\x00" in item:
                raise ValueError("evidence must not contain NUL characters")
        try:
            encoded = json.dumps(value, ensure_ascii=False, allow_nan=False, separators=(",", ":"))
            size = len(encoded.encode())
        except (ValueError, RecursionError) as error:
            raise ValueError("evidence must be valid UTF-8 JSON") from error
        limit = info.context or MAX_EVIDENCE_BYTES
        if size > limit:
            raise ValueError("evidence exceeds the JSON size limit")
        return value


class CanaryVerdict(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)

    check_id: str = Field(max_length=128, pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
    status: Literal["ok", "fail"]
    summary: str = Field(min_length=1, max_length=1024, pattern=r"^[^\x00]+$")
    ran_at: AwareDatetime


class ResultSubmission(RunSubmission):
    duration_ms: int = Field(ge=0, le=2_147_483_647)
    ran_at: AwareDatetime
    canary: CanaryVerdict | None = None

    @field_validator("ran_at", mode="before")
    @classmethod
    def require_timestamp(cls, value: object) -> datetime:
        if not isinstance(value, str) or "T" not in value:
            raise ValueError("ran_at must be an ISO timestamp with a timezone")
        return datetime.fromisoformat(value)


class ReportSubmission(RunSubmission):
    started_at: AwareDatetime
    ended_at: AwareDatetime

    @field_validator("started_at", "ended_at", mode="before")
    @classmethod
    def require_utc_timestamp(cls, value: object) -> datetime:
        if not isinstance(value, str) or not re.fullmatch(
            r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}"
            r"(?:\.[0-9]{1,6})?(?:Z|\+00:00)",
            value,
        ):
            raise ValueError("expected an ISO timestamp in UTC")
        return datetime.fromisoformat(value)

    @model_validator(mode="after")
    def check_duration(self) -> Self:
        if not self.started_at <= self.ended_at or self.duration_ms > 2_147_483_647:
            raise ValueError("run duration is out of bounds")
        return self

    @property
    def duration_ms(self) -> int:
        delta = self.ended_at - self.started_at
        return (delta.days * 86_400 + delta.seconds) * 1000 + delta.microseconds // 1000


class ResultHistory(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    status: CheckStatus
    probe_status: CheckStatus
    summary: str
    evidence: Evidence
    duration_ms: int
    ran_at: datetime


class ReportHistory(ResultHistory):
    started_at: datetime


class CheckDetail(BaseModel):
    definition: CheckDefinition
    status: BoardStatus
    pending_since: datetime | None = None
    history: list[ResultHistory | ReportHistory]
    manifest_available: bool | None = None

    @field_serializer("definition", mode="wrap", when_used="json")
    def serialize_definition(
        self, definition: CheckDefinition, serialize: SerializerFunctionWrapHandler
    ) -> dict[str, JsonValue]:
        fields: dict[str, JsonValue] = serialize(definition)
        if isinstance(definition, ProbeCheckDefinition) and not isinstance(
            definition, HttpCheckDefinition
        ):
            # These are required by the dashboard's probe response schema, not check settings.
            fields.update(expected_statuses=[200], expected_text=None, expected_json=None)
        return fields


class CheckSummary(BaseModel):
    id: str
    name: str
    status: BoardStatus
    pending_since: datetime | None = None
    summary: str | None
    last_run_at: datetime | None
    manifest_available: bool | None = None


class ReportCheckSummary(CheckSummary):
    type: Literal["report"] = "report"
    last_success_at: datetime | None
    last_error: str | None


class CheckGroup(BaseModel):
    name: str
    status: BoardStatus
    checks: list[CheckSummary | ReportCheckSummary]


class ChecksOverview(BaseModel):
    status: BoardStatus | None
    groups: list[CheckGroup]


def parse_catalog(path: Path) -> list[CheckDefinition]:
    raw = path.read_bytes()
    adapter = TypeAdapter[list[CheckDefinition]](list[CheckDefinition])
    try:
        return adapter.validate_json(raw)
    except ValidationError as error:
        rejected = [
            issue["loc"]
            for issue in error.errors(include_input=False, include_url=False)
            if issue["type"] == "extra_forbidden"
        ]
        if not rejected:
            raise
        # Variant validation knows the array index, but the catalog owner needs the check ID.
        catalog = json.loads(raw)
        messages = []
        for index, _, *keys in rejected:
            assert isinstance(index, int)
            check_id = catalog[index].get("id")
            label = (
                repr(check_id)
                if isinstance(check_id, str) and re.fullmatch(CHECK_ID_PATTERN, check_id)
                else f"#{index + 1}"
            )
            field = ".".join(map(str, keys))
            messages.append(f"check {label} rejects {field!r}")
        raise ValueError(f"{path}: {'; '.join(messages)}") from None


def load_definitions(path: Path) -> list[CheckDefinition]:
    definitions = parse_catalog(path)
    ids: set[str] = set()
    if sum(isinstance(definition, CanaryCheckDefinition) for definition in definitions) > 1:
        raise ValueError("only one probe network canary may be configured")
    catalog = {definition.id: definition for definition in definitions}
    for definition in definitions:
        if definition.id == WORKER_CHECK_ID or isinstance(definition, WorkerHealthDefinition):
            raise ValueError("pocket-worker is reserved for the server")
        if definition.id in ids:
            raise ValueError(f"duplicate check ID: {definition.id}")
        ids.add(definition.id)
        if isinstance(definition, CollectorRuleDefinition):
            source = catalog.get(definition.target)
            if (
                not isinstance(source, CollectorCheckDefinition)
                or source.interval_seconds != definition.interval_seconds
            ):
                raise ValueError(f"{definition.id}: expected a collector with the same interval")
    return definitions


def add_worker_check(definitions: list[CheckDefinition]) -> None:
    interval = min(
        (item.interval_seconds for item in definitions if isinstance(item, ProbeCheckDefinition)),
        default=None,
    )
    if interval is None:
        return
    definitions.append(
        WorkerHealthDefinition(
            id=WORKER_CHECK_ID,
            group="Pocket",
            name="Worker",
            target="worker",
            interval_seconds=interval,
            timeout_seconds=1,
            severity="high",
            failures_to_fail=1,
        )
    )


def now_utc() -> datetime:
    return datetime.now(UTC)
