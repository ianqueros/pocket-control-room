from datetime import UTC, datetime, timedelta

from pocket.domain.check_status import BoardTime, check_status
from pocket.domain.checks import ReportCheckDefinition, TcpCheckDefinition
from pocket.store.models import Check


def test_stale_probe_waits_for_worker_progress_before_showing_pending() -> None:
    start = datetime(2026, 4, 15, tzinfo=UTC)
    grace = start + timedelta(minutes=2)
    deadline = grace + timedelta(minutes=3)
    just_before = deadline - timedelta(microseconds=1)
    check = Check(active_since=start, last_run_at=start + timedelta(minutes=1), last_status="ok")
    definition = TcpCheckDefinition(
        id="web-port",
        name="Web port",
        group="Web",
        severity="high",
        target="web.example.invalid:443",
        interval_seconds=60,
        timeout_seconds=5,
    )

    fresh = BoardTime(just_before, grace, None, None)
    assert check_status(check, definition, fresh, None).status == "ok"
    unconfirmed = BoardTime(deadline, grace, None, just_before)
    assert check_status(check, definition, unconfirmed, None).status == "stale"
    confirmed = BoardTime(deadline, grace, None, deadline)
    reading = check_status(check, definition, confirmed, None)
    assert reading.status == "pending"
    assert reading.pending_since == deadline
    assert check_status(check, definition, confirmed, "stale").status == "stale"


def test_report_grace_extends_deadline_but_does_not_age_a_drift_check() -> None:
    start = datetime(2026, 4, 15, tzinfo=UTC)
    resumed = start + timedelta(minutes=2)
    deadline = resumed + timedelta(seconds=30)
    check = Check(active_since=start, last_run_at=start, last_status="warn")
    report = ReportCheckDefinition(
        id="deployment-run",
        name="Deployment run",
        group="Ops",
        severity="low",
        report_host="web",
        report_schedule="every 60s",
        report_grace_seconds=30,
    )
    before = BoardTime(deadline - timedelta(microseconds=1), resumed, resumed, None)
    at_deadline = BoardTime(deadline, resumed, resumed, None)
    assert check_status(check, report, before, None).status == "warn"
    late = check_status(check, report, at_deadline, None)
    assert late.status == "fail"
    assert late.last_error == "Scheduled run report is late"

    drift = ReportCheckDefinition.model_validate({**report.model_dump(), "drift_host": "web"})
    check.report_late_at = deadline
    assert check_status(check, drift, at_deadline, "fail").status == "warn"
