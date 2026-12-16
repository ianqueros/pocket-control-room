import json
import re
from datetime import UTC, datetime, timedelta
from ipaddress import ip_address
from pathlib import Path
from typing import Annotated, Literal, Self
from urllib.parse import urlsplit

from pydantic import (
    AwareDatetime,
    BaseModel,
    ConfigDict,
    Field,
    JsonValue,
    StringConstraints,
    TypeAdapter,
    ValidationInfo,
    field_validator,
    model_validator,
)

from shared.core.report_schedule import parse_schedule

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


class ExpectedJSON(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)

    path: list[Annotated[str, StringConstraints(max_length=256)]] = Field(
        min_length=1, max_length=32
    )
    value: str = Field(max_length=4096)


class BaseCheckDefinition(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, hide_input_in_errors=True)

    id: str = Field(max_length=128, pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$")
    group: str = Field(min_length=1, max_length=128)
    name: str = Field(min_length=1, max_length=128)
    severity: Severity
    drift_host: str | None = Field(
        default=None, max_length=128, pattern=r"^[a-z0-9]+(?:-[a-z0-9]+)*$"
    )


class ProbeCheckDefinition(BaseCheckDefinition):
    type: Literal["http", "tls", "tcp", "collector", "collector-rule", "worker", "canary"]
    target: str = Field(min_length=1, max_length=2048)
    alternate_targets: list[Annotated[str, Field(min_length=1, max_length=2048)]] = Field(
        default_factory=list, max_length=3
    )
    interval_seconds: int = Field(gt=0, le=31_536_000)
    timeout_seconds: int = Field(gt=0, le=86_400)
    failures_to_fail: int = Field(default=2, ge=1, le=2_147_483_647)
    failure_duration_seconds: int | None = Field(default=None, gt=0, le=31_536_000)
    expected_statuses: list[Annotated[int, Field(ge=100, le=599)]] = Field(
        default_factory=lambda: [200], min_length=1, max_length=500
    )
    expected_text: str | None = Field(default=None, max_length=4096)
    expected_json: ExpectedJSON | None = None
    expected_json_array: bool = False
    ssh_user: str | None = Field(default=None, pattern=r"^[a-z_][a-z0-9_-]*$")
    ssh_host_key: str | None = Field(
        default=None, max_length=128, pattern=r"^ssh-ed25519 [A-Za-z0-9+/]{68}$"
    )
    rule: CollectorRule | None = None
    allowed_sockets: list[str] | None = None

    @model_validator(mode="after")
    def check_target(self) -> Self:
        if any(char.isspace() or ord(char) < 32 for char in self.target):
            raise ValueError("target must not contain whitespace or control characters")
        if self.type == "collector-rule":
            if (self.rule is None) == (self.drift_host is None) or (
                (self.rule == "sockets") != (self.allowed_sockets is not None)
            ):
                raise ValueError("derived checks need a collector rule or drift host")
        elif (
            self.rule is not None or self.allowed_sockets is not None or self.drift_host is not None
        ):
            raise ValueError("only derived probes have collector rules or a drift host")
        if self.drift_host is not None and self.severity != "low":
            raise ValueError("drift checks must have low severity")
        if self.type == "collector":
            if self.ssh_user is None or self.ssh_host_key is None:
                raise ValueError("collector checks need a user and a pinned host key")
        elif self.ssh_user is not None or self.ssh_host_key is not None:
            raise ValueError("only collectors have SSH settings")
        if self.type != "http" and (
            self.expected_statuses != [200]
            or self.expected_text is not None
            or self.expected_json is not None
            or self.expected_json_array
        ):
            raise ValueError("only HTTP checks have HTTP expectations")
        if self.type == "canary":
            hosts = {self.canary_host(target) for target in [self.target, *self.alternate_targets]}
            if not self.alternate_targets or len(hosts) != 1 + len(self.alternate_targets):
                raise ValueError("the canary needs at least two distinct hostnames")
            return self
        if self.alternate_targets:
            raise ValueError("only the canary has alternate targets")
        if self.type in ("collector-rule", "worker"):
            return self
        target = urlsplit(self.target if self.type == "http" else f"//{self.target}")
        port = target.port  # Also rejects non-numeric and out-of-range ports.
        if not target.hostname or target.username is not None or port == 0:
            raise ValueError("target must have a host, a valid port, and no user info")
        if self.type == "http":
            if target.scheme not in {"http", "https"} or target.fragment:
                raise ValueError("HTTP target must be an HTTP(S) URL without a fragment")
        elif target.path or target.query or target.fragment or port is None:
            raise ValueError("network targets must be host:port")
        return self

    @staticmethod
    def canary_host(value: str) -> str:
        target = urlsplit(value)
        host = target.hostname
        if (
            target.scheme != "https"
            or not host
            or len(host) > 253
            or target.username is not None
            or target.port == 0
            or target.fragment
            or any(char.isspace() or ord(char) < 32 for char in value)
        ):
            raise ValueError("canary targets must be HTTPS URLs with hostnames and no credentials")
        host = host.rstrip(".")
        try:
            ip_address(host)
        except ValueError:
            return host
        raise ValueError("canary targets must use hostnames, not IP addresses")


class ReportCheckDefinition(BaseCheckDefinition):
    type: Literal["report"]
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


type CheckDefinition = Annotated[
    ProbeCheckDefinition | ReportCheckDefinition, Field(discriminator="type")
]
CHECK_DEFINITION: TypeAdapter[CheckDefinition] = TypeAdapter(CheckDefinition)


class WorkerCheck(ProbeCheckDefinition):
    last_run_at: datetime | None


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


def load_definitions(path: Path) -> list[CheckDefinition]:
    adapter = TypeAdapter[list[CheckDefinition]](list[CheckDefinition])
    definitions = adapter.validate_json(path.read_bytes())
    ids: set[str] = set()
    if sum(definition.type == "canary" for definition in definitions) > 1:
        raise ValueError("only one probe network canary may be configured")
    catalog = {definition.id: definition for definition in definitions}
    for definition in definitions:
        if definition.id == WORKER_CHECK_ID or definition.type == "worker":
            raise ValueError("pocket-worker is reserved for the server")
        if definition.id in ids:
            raise ValueError(f"duplicate check ID: {definition.id}")
        ids.add(definition.id)
        if definition.type == "collector-rule":
            source = catalog.get(definition.target)
            if (
                source is None
                or source.type != "collector"
                or source.interval_seconds != definition.interval_seconds
            ):
                raise ValueError(f"{definition.id}: expected a collector with the same interval")
    return definitions


def now_utc() -> datetime:
    return datetime.now(UTC)
