from datetime import datetime, timedelta

from sqlalchemy import DateTime, Integer, and_, cast, func, literal, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from shared.core.alerts import AlertSettings, IncidentView, Problem, ProblemStatus
from shared.core.checks import (
    BoardStatus,
    CheckDefinition,
    CheckStatus,
    Evidence,
    ProbeCheckDefinition,
)
from shared.core.collector import (
    FAILED_RUN_WINDOW,
    REPORT_LIMIT,
    FailedRun,
    ScheduledJobs,
    run_problem,
)
from shared.core.database.groups import cancel_pending, discard_unsealed_transitions, queue_change
from shared.core.database.models import Check, Incident

FLAP_WINDOW = timedelta(hours=1)
FLAP_OPENS = 3
OPEN_INCIDENT_JOIN = and_(
    Incident.check_id == Check.id, Incident.closed_at.is_(None), Incident.event_key.is_(None)
)


def stale_since(check: Check, definition: ProbeCheckDefinition, grace_at: datetime) -> datetime:
    return max(check.last_run_at or check.active_since, check.active_since, grace_at) + timedelta(
        seconds=3 * definition.interval_seconds
    )


def current_status(
    check: Check, definition: ProbeCheckDefinition, now: datetime, grace_at: datetime
) -> CheckStatus:
    if check.last_status is None:
        return "stale"
    if definition.type != "worker" and now >= stale_since(check, definition, grace_at):
        return "stale"
    return check.last_status


def board_status(
    check: Check,
    definition: ProbeCheckDefinition,
    now: datetime,
    grace_at: datetime,
    worker_progress_at: datetime | None,
    incident_status: ProblemStatus | None,
) -> tuple[BoardStatus, datetime | None]:
    if check.flap_changed_at is not None:
        return "flapping", None
    status = current_status(check, definition, now, grace_at)
    if definition.rule == "job-failures" or (
        definition.type == "collector-rule" and status == "stale"
    ):
        return status, None
    if status == "probe-problem":
        return status, None
    if incident_status is not None:
        return incident_status, None
    if status == "stale":
        deadline = stale_since(check, definition, grace_at)
        if (
            definition.type not in ("collector-rule", "worker")
            and worker_progress_at is not None
            and worker_progress_at >= deadline
        ):
            return "pending", deadline
    elif check.failure_since is not None or status == "fail":
        return "pending", check.failure_since or check.last_run_at
    return status, None


async def open_incident(session: AsyncSession, check_id: str) -> Incident | None:
    return await session.scalar(
        select(Incident).where(
            Incident.check_id == check_id,
            Incident.closed_at.is_(None),
            Incident.event_key.is_(None),
        )
    )


def stale_problem(check: Check) -> Problem:
    return Problem(
        status="stale",
        summary="No result in three check intervals",
        evidence={"last_run_at": check.last_run_at.isoformat() if check.last_run_at else None},
    )


async def update_flap(
    session: AsyncSession,
    policy: AlertSettings,
    check: Check,
    status: CheckStatus,
    now: datetime,
    observed_at: datetime,
) -> None:
    if check.flap_changed_at is None:
        return
    if check.flap_status != status:
        check.flap_changed_at = now
        check.flap_status = status
    elif observed_at - check.flap_changed_at >= FLAP_WINDOW:
        check.flap_changed_at = None
        check.flap_status = None
        latest = await session.scalar(
            select(Incident)
            .where(Incident.check_id == check.id, Incident.event_key.is_(None))
            .order_by(Incident.opened_at.desc(), Incident.id.desc())
            .limit(1)
        )
        assert latest is not None
        await queue_change(
            session, policy, latest, now, "stable", status, "State unchanged for 60 min"
        )


async def observe(
    session: AsyncSession,
    policy: AlertSettings,
    check: Check,
    definition: CheckDefinition,
    status: CheckStatus,
    summary: str,
    evidence: Evidence,
    now: datetime,
    *,
    stale_at: datetime | None = None,
    confirmed_at: datetime | None = None,
) -> None:
    """Observe the check while the caller holds its row lock."""
    timed = isinstance(definition, ProbeCheckDefinition) and definition.drift_host is None
    if status != "ok":
        check.recovery_since = None
    was_flapping = check.flap_changed_at is not None
    if was_flapping:
        await update_flap(session, policy, check, status, now, confirmed_at or now)
    if (
        status == "probe-problem"
        or (status == "warn" and definition.drift_host is None)
        or (definition.type == "collector-rule" and status == "stale")
    ):
        return
    incident = await open_incident(session, check.id)
    if status == "ok":
        if incident is None:
            return
        if timed:
            run_at = check.last_run_at
            assert run_at is not None
            if check.recovery_since is None:
                check.recovery_since = run_at
                return
            if run_at - check.recovery_since < timedelta(seconds=policy.recovery_seconds):
                return
            check.recovery_since = None
        closed_at = max(now, incident.opened_at)
        incident.closed_at = closed_at
        silent = await cancel_pending(session, incident, closed_at)
        if not silent and not was_flapping:
            await queue_change(session, policy, incident, now, "recovery", "ok", summary)
        return

    if (
        incident is None
        and isinstance(definition, ProbeCheckDefinition)
        and definition.drift_host is None
        and definition.type != "worker"
    ):
        if status == "stale":
            assert stale_at is not None and confirmed_at is not None
            age = confirmed_at - stale_at
            misses = 3 + age // timedelta(seconds=definition.interval_seconds)
        else:
            assert check.last_run_at is not None and check.failure_since is not None
            age = check.last_run_at - check.failure_since
            misses = check.consecutive_failures
        if misses < definition.failures_to_fail or age < policy.failure_duration(definition):
            return

    problem = (
        stale_problem(check)
        if status == "stale"
        else Problem(status=status, summary=summary, evidence=evidence)
    )
    snapshot = problem.model_dump(mode="json")
    if incident is not None:
        incident.last_problem = snapshot
        incident.last_observed_run_at = check.last_run_at
        return
    incident = Incident(
        check_id=check.id,
        check_name=definition.name,
        severity=definition.severity,
        opened_at=now,
        first_problem=snapshot,
        last_problem=snapshot,
        last_observed_run_at=check.last_run_at,
    )
    session.add(incident)
    await session.flush()
    if was_flapping:
        return
    if timed:
        recent = await session.scalar(
            select(func.count())
            .select_from(Incident)
            .where(
                Incident.check_id == check.id,
                Incident.event_key.is_(None),
                Incident.opened_at >= now - FLAP_WINDOW,
            )
        )
        if recent is not None and recent >= FLAP_OPENS:
            check.flap_changed_at = now
            check.flap_status = status
            await discard_unsealed_transitions(session, check.id)
            await queue_change(
                session, policy, incident, now, "flapping", status, "3 incidents in 60 min"
            )
            return
    await queue_change(session, policy, incident, now, "open", status, problem.summary)


async def observe_failed_runs(
    session: AsyncSession,
    policy: AlertSettings,
    check: Check,
    definition: CheckDefinition,
    jobs: ScheduledJobs,
    now: datetime,
) -> None:
    """A run ID opens at most one incident, including across collector restarts."""
    runs = {str(run.id): run for run in jobs.failed}
    incidents = await session.scalars(
        select(Incident).where(
            Incident.check_id == check.id,
            Incident.event_key.is_not(None),
            or_(Incident.closed_at.is_(None), Incident.event_key.in_(runs)),
        )
    )
    for incident in incidents:
        event_key = incident.event_key
        assert event_key is not None
        if event_key in runs:
            del runs[event_key]
        elif incident.closed_at is None and (
            len(jobs.failed) < REPORT_LIMIT
            or FailedRun.model_validate(incident.first_problem["evidence"]).requested_at
            <= jobs.now - FAILED_RUN_WINDOW
        ):
            # Leaving the report window is not a successful rerun. Do not send a recovery.
            incident.closed_at = max(now, incident.opened_at)
            await cancel_pending(session, incident, now, cancel_open=False)
    if not runs:
        return
    opened = []
    for event_key, run in runs.items():
        summary, evidence = run_problem(run)
        snapshot = Problem(status="fail", summary=summary, evidence=evidence).model_dump(
            mode="json"
        )
        incident = Incident(
            check_id=check.id,
            check_name=definition.name,
            event_key=event_key,
            severity=definition.severity,
            opened_at=now,
            first_problem=snapshot,
            last_problem=snapshot,
            last_observed_run_at=check.last_run_at,
        )
        opened.append(incident)
    session.add_all(opened)
    await session.flush()
    for incident in opened:
        summary = Problem.model_validate(incident.first_problem).summary
        await queue_change(session, policy, incident, now, "open", "fail", summary)


async def maintain_incidents(
    session: AsyncSession,
    policy: AlertSettings,
    now: datetime,
    grace_at: datetime,
    *,
    worker_progress_at: datetime | None,
) -> None:
    """Require fresh worker progress before the stale timers can advance."""
    if worker_progress_at is None:
        return
    elapsed = func.extract(
        "epoch",
        literal(worker_progress_at, DateTime(timezone=True))
        - func.greatest(Check.last_run_at, Check.active_since, grace_at),
    )
    checks = await session.scalars(
        select(Check)
        .where(
            Check.retired_at.is_(None),
            Check.definition["type"].astext.not_in(("report", "collector-rule", "worker")),
            elapsed >= 3 * cast(Check.definition["interval_seconds"].astext, Integer),
        )
        .order_by(Check.id)
    )
    # The caller holds the installation lock, also required by check writers.
    for check in checks:
        definition = ProbeCheckDefinition.model_validate(check.definition)
        await observe(
            session,
            policy,
            check,
            definition,
            "stale",
            "",
            {},
            now,
            stale_at=stale_since(check, definition, grace_at),
            confirmed_at=worker_progress_at,
        )


async def incident_views(session: AsyncSession, check_id: str | None = None) -> list[IncidentView]:
    query = select(Incident)
    if check_id is None:
        query = query.join(Check, Check.id == Incident.check_id).where(
            Check.retired_at.is_(None), Incident.closed_at.is_(None)
        )
    else:
        query = query.where(Incident.check_id == check_id)
    incidents = await session.scalars(query.order_by(Incident.opened_at.desc(), Incident.id.desc()))
    return [IncidentView.model_validate(incident) for incident in incidents]
