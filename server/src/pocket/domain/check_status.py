from dataclasses import dataclass
from datetime import datetime, timedelta
from typing import Protocol

from pocket.domain.alerts import ProblemStatus
from pocket.domain.checks import (
    BoardStatus,
    CheckDefinition,
    CheckStatus,
    CollectorRuleDefinition,
    ProbeCheckDefinition,
    ReportCheckDefinition,
    WorkerProbeDefinition,
)
from pocket.domain.report_schedule import parse_schedule

LATE_SUMMARY = "Scheduled run report is late"


class CheckState(Protocol):
    active_since: datetime
    last_run_at: datetime | None
    last_status: CheckStatus | None
    failure_since: datetime | None
    flap_changed_at: datetime | None
    report_last_success_at: datetime | None
    report_last_error: str | None
    report_late_at: datetime | None


@dataclass(frozen=True)
class BoardTime:
    now: datetime
    stale_grace_at: datetime
    report_grace_at: datetime | None
    worker_progress_at: datetime | None


@dataclass(frozen=True)
class BoardReading:
    status: BoardStatus
    pending_since: datetime | None = None
    last_error: str | None = None


def stale_since(
    check: CheckState, definition: ProbeCheckDefinition, grace_at: datetime
) -> datetime:
    anchor = max(check.last_run_at or check.active_since, check.active_since, grace_at)
    return anchor + definition.stale_after


def current_status(
    check: CheckState, definition: ProbeCheckDefinition, now: datetime, grace_at: datetime
) -> CheckStatus:
    if check.last_status is None:
        return "stale"
    if definition.ages_when_missing and now >= stale_since(check, definition, grace_at):
        return "stale"
    return check.last_status


def report_deadline(check: CheckState, definition: ReportCheckDefinition) -> datetime:
    grace = timedelta(seconds=definition.report_grace_seconds)
    anchor = max(check.active_since, check.last_run_at or check.active_since)
    schedule = parse_schedule(definition.report_schedule)
    slot = (
        anchor + schedule
        if isinstance(schedule, timedelta)
        else schedule.next_slot(anchor, inclusive=anchor != check.last_run_at)
    )
    deadline = slot + grace
    # A warning counts as a run but never advances last success. Its own schedule still applies.
    if (
        definition.report_max_age_seconds is not None
        and check.last_status == "ok"
        and check.report_last_success_at is not None
    ):
        deadline = min(
            deadline,
            check.report_last_success_at + timedelta(seconds=definition.report_max_age_seconds),
        )
    return deadline


def with_report_grace(
    deadline: datetime, definition: ReportCheckDefinition, grace_at: datetime | None
) -> datetime:
    if grace_at is not None:
        return max(deadline, grace_at + timedelta(seconds=definition.report_grace_seconds))
    return deadline


def probe_board_status(
    check: CheckState,
    definition: ProbeCheckDefinition,
    time: BoardTime,
    incident_status: ProblemStatus | None,
) -> BoardReading:
    if check.flap_changed_at is not None:
        return BoardReading("flapping")
    status = current_status(check, definition, time.now, time.stale_grace_at)
    if isinstance(definition, CollectorRuleDefinition) and (
        definition.rule == "job-failures" or status == "stale"
    ):
        return BoardReading(status)
    if status == "probe-problem":
        return BoardReading(status)
    if incident_status is not None:
        return BoardReading(incident_status)
    if status == "stale":
        if isinstance(definition, WorkerProbeDefinition) and time.worker_progress_at is not None:
            deadline = stale_since(check, definition, time.stale_grace_at)
            if time.worker_progress_at >= deadline:
                return BoardReading("pending", pending_since=deadline)
    elif check.failure_since is not None or status == "fail":
        return BoardReading("pending", pending_since=check.failure_since or check.last_run_at)
    return BoardReading(status)


def check_status(
    check: CheckState,
    definition: CheckDefinition,
    time: BoardTime,
    incident_status: ProblemStatus | None,
) -> BoardReading:
    if definition.drift_host is not None:
        return BoardReading(check.last_status or "stale")
    if isinstance(definition, ReportCheckDefinition):
        if check.report_late_at is not None or time.now >= with_report_grace(
            report_deadline(check, definition), definition, time.report_grace_at
        ):
            return BoardReading("fail", last_error=LATE_SUMMARY)
        return BoardReading(check.last_status or "stale", last_error=check.report_last_error)
    return probe_board_status(check, definition, time, incident_status)
