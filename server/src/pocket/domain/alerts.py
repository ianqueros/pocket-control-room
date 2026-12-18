from collections.abc import Callable
from datetime import UTC, datetime, time, timedelta
from pathlib import Path
from typing import Annotated, Literal, Self
from zoneinfo import ZoneInfo

from pydantic import BaseModel, ConfigDict, Field, HttpUrl, model_validator

from pocket.domain.checks import (
    STALE_INTERVALS,
    BoardStatus,
    CanaryCheckDefinition,
    Evidence,
    ProbeCheckDefinition,
    Severity,
)

type Clock = Callable[[], datetime]
type ProblemStatus = Literal["warn", "fail", "stale"]
type Channel = Literal["telegram", "email"]
type ChangeKind = Literal["open", "recovery", "reminder", "flapping", "stable"]
type Event = ChangeKind | Literal["group", "summary", "test"]
CHANNELS: tuple[Channel, ...] = ("telegram", "email")
FLAP_WINDOW_MINUTES = 60
FLAP_WINDOW = timedelta(minutes=FLAP_WINDOW_MINUTES)
FLAP_OPENS = 3
STATUS_TEXT: dict[BoardStatus, str] = {
    "ok": "OK",
    "warn": "Warning",
    "fail": "Failed",
    "pending": "Pending",
    "flapping": "Flapping",
    "stale": "Stale",
    "probe-problem": "Probe problem",
}


def duration_text(delta: timedelta) -> str:
    days, remainder = divmod(int(delta.total_seconds()), 86_400)
    hours, remainder = divmod(remainder, 3600)
    minutes, seconds = divmod(remainder, 60)
    parts = [
        f"{n}{unit}" for n, unit in ((days, "d"), (hours, "h"), (minutes, "m"), (seconds, "s")) if n
    ]
    return " ".join(parts[:2]) or "0s"


def short(summary: str) -> str:
    line = " ".join(summary.split())
    return f"{line[:219]}…" if len(line) > 220 else line


class AlertSettings(BaseModel):
    model_config = ConfigDict(extra="forbid")

    timezone: str
    quiet_from: time
    quiet_until: time
    summary_at: time
    public_base_url: HttpUrl
    email_from: str
    email_to: str
    failure_duration_seconds: dict[Severity, Annotated[int, Field(gt=0, le=31_536_000)]] = Field(
        default={"high": 180, "medium": 600, "low": 1800}
    )
    canary_failure_duration_seconds: int = Field(default=300, gt=0, le=31_536_000)
    recovery_seconds: int = Field(default=300, gt=0, le=31_536_000)

    @model_validator(mode="after")
    def validate_schedule(self) -> Self:
        ZoneInfo(self.timezone)
        times = (self.quiet_from, self.quiet_until, self.summary_at)
        if any(item.tzinfo is not None for item in times):
            raise ValueError("alert schedule times must be local clock times")
        if self.quiet_from == self.quiet_until:
            raise ValueError("quiet hours must have different start and end times")
        if self.failure_duration_seconds.keys() != {"high", "medium", "low"}:
            raise ValueError("a failure duration is required for each severity")
        return self

    def failure_duration(self, definition: ProbeCheckDefinition) -> timedelta:
        seconds = definition.failure_duration_seconds
        if seconds is None:
            seconds = (
                self.canary_failure_duration_seconds
                if isinstance(definition, CanaryCheckDefinition)
                else self.failure_duration_seconds[definition.severity]
            )
        return timedelta(seconds=seconds)

    @classmethod
    def load(cls, path: Path) -> Self:
        return cls.model_validate_json(path.read_bytes())

    def quiet_release(self, now: datetime) -> datetime:
        zone = ZoneInfo(self.timezone)
        local = now.astimezone(zone)
        day = local.date()
        wall_time = local.time()
        if self.quiet_from < self.quiet_until:
            if not self.quiet_from <= wall_time < self.quiet_until:
                return now
        elif wall_time >= self.quiet_from:
            day += timedelta(days=1)
        elif wall_time >= self.quiet_until:
            return now
        return datetime.combine(day, self.quiet_until, zone).astimezone(UTC)

    def summary_slot(self, now: datetime) -> datetime:
        zone = ZoneInfo(self.timezone)
        return datetime.combine(now.astimezone(zone).date(), self.summary_at, zone)

    def link(self, check_id: str | None = None) -> str:
        base = str(self.public_base_url).rstrip("/")
        return f"{base}/checks/{check_id}" if check_id is not None else f"{base}/"


class Problem(BaseModel):
    status: ProblemStatus
    summary: str
    evidence: Evidence


def stale_problem(last_run_at: datetime | None) -> Problem:
    return Problem(
        status="stale",
        summary=f"No result in {STALE_INTERVALS} check intervals",
        evidence={"last_run_at": last_run_at.isoformat() if last_run_at else None},
    )


class IncidentView(BaseModel):
    model_config = ConfigDict(from_attributes=True)

    id: int
    check_id: str
    check_name: str
    severity: Severity
    event_key: str | None
    opened_at: datetime
    closed_at: datetime | None
    first_problem: Problem
    last_problem: Problem
    quiet_suppressed: bool


class ChannelState(BaseModel):
    channel: Channel
    last_sent_at: datetime | None
    last_grouped_at: datetime | None
    last_error_at: datetime | None
    last_error: str | None


class TestResult(BaseModel):
    channel: Channel
    sent_at: datetime | None
    last_error: str | None
