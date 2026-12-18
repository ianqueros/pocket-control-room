from datetime import datetime

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from pocket.domain.alerts import AlertSettings
from pocket.domain.check_status import LATE_SUMMARY, report_deadline, with_report_grace
from pocket.domain.checks import ReportCheckDefinition, ReportSubmission
from pocket.store.groups import cancel_pending, seal_due_groups
from pocket.store.incidents import observe, open_incident
from pocket.store.models import AlertChange, Check, CheckResult, Delivery, Incident, check_is


async def observe_late_report(
    session: AsyncSession,
    policy: AlertSettings,
    check: Check,
    definition: ReportCheckDefinition,
    now: datetime,
    deadline: datetime,
) -> None:
    check.report_late_at = deadline
    check.report_last_error = LATE_SUMMARY
    await observe(
        session,
        policy,
        check,
        definition,
        "fail",
        LATE_SUMMARY,
        {
            "report_due_at": deadline.isoformat(),
            "last_run_at": check.last_run_at.isoformat() if check.last_run_at else None,
        },
        now,
    )


def _is_only_late(incident: Incident) -> bool:
    return all(
        problem.get("summary") == LATE_SUMMARY
        and isinstance(evidence := problem.get("evidence"), dict)
        and "report_due_at" in evidence
        for problem in (incident.first_problem, incident.last_problem)
    )


async def _discard_unannounced_late(
    session: AsyncSession, incident: Incident, now: datetime
) -> None:
    # Sealed groups and legacy deliveries are immutable records. Recover those normally.
    announced = await session.scalar(
        select(
            select(AlertChange.id)
            .where(
                AlertChange.incident_id == incident.id, AlertChange.delivery_event_id.is_not(None)
            )
            .exists()
            | select(Delivery.id).where(Delivery.incident_id == incident.id).exists()
        )
    )
    if not announced:
        await cancel_pending(session, incident, now)
        await session.delete(incident)
        await session.flush()


async def record_report(
    session: AsyncSession,
    check: Check,
    definition: ReportCheckDefinition,
    report: ReportSubmission,
    policy: AlertSettings,
    now: datetime,
) -> None:
    # End time identifies a run within a check. Retries and old deliveries are acknowledged
    # without rewriting history, affecting alerts, or extending the deadline.
    if check.last_run_at is not None and report.ended_at <= check.last_run_at:
        return
    late_at = check.report_late_at
    previous_deadline = report_deadline(check, definition) if late_at is not None else None
    session.add(
        CheckResult(
            check_id=check.id,
            started_at=report.started_at,
            ran_at=report.ended_at,
            status=report.status,
            probe_status=report.status,
            summary=report.summary,
            evidence=report.evidence,
            duration_ms=report.duration_ms,
        )
    )
    check.last_run_at = report.ended_at
    check.last_status = report.status
    if report.status == "ok":
        check.report_last_success_at = report.ended_at
    elif report.status == "fail":
        check.report_last_error = report.summary

    deadline = report_deadline(check, definition)
    late_incident = await open_incident(session, check.id) if late_at is not None else None
    only_late = late_incident is not None and _is_only_late(late_incident)
    if (
        late_at is not None
        and previous_deadline is not None
        and deadline > previous_deadline
        and report.ended_at <= late_at
        and report.status != "fail"
    ):
        check.report_late_at = None
        if check.report_last_error == LATE_SUMMARY:
            check.report_last_error = None
        if late_incident is not None and only_late:
            await _discard_unannounced_late(session, late_incident, now)
    await seal_due_groups(session, policy, now)
    if report.status != "fail" and now >= deadline:
        # Maintenance, not a replayed run, observes the absence of a subsequent report.
        # In restart grace, an old success must not make an existing incident look healthy.
        if check.report_late_at is None and await open_incident(session, check.id) is not None:
            check.report_late_at = deadline
        return
    check.report_late_at = None
    status = "ok" if report.status == "warn" and only_late else report.status
    await observe(session, policy, check, definition, status, report.summary, report.evidence, now)


async def maintain_reports(
    session: AsyncSession,
    policy: AlertSettings,
    now: datetime,
    grace_at: datetime | None,
) -> None:
    checks = await session.scalars(
        select(Check)
        .where(
            Check.retired_at.is_(None),
            check_is(ReportCheckDefinition),
            Check.definition["drift_host"].astext.is_(None),
            Check.report_late_at.is_(None),
        )
        .order_by(Check.id)
    )
    for check in checks:
        definition = ReportCheckDefinition.model_validate(check.definition)
        deadline = with_report_grace(report_deadline(check, definition), definition, grace_at)
        if now >= deadline:
            # All report writers hold the installation lock. Lock the check only when due.
            await session.refresh(check, with_for_update=True)
            await observe_late_report(session, policy, check, definition, now, deadline)
