from datetime import datetime, timedelta

from sqlalchemy import DateTime, Integer, and_, cast, func, literal, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from pocket.domain.alerts import (
    FLAP_OPENS,
    FLAP_WINDOW,
    FLAP_WINDOW_MINUTES,
    AlertSettings,
    IncidentView,
    Problem,
    ProblemStatus,
    stale_problem,
)
from pocket.domain.check_status import stale_since
from pocket.domain.checks import (
    CHECK_DEFINITION,
    STALE_INTERVALS,
    BaseCheckDefinition,
    CheckStatus,
    CollectorRuleDefinition,
    Evidence,
    ProbeCheckDefinition,
    WorkerProbeDefinition,
)
from pocket.domain.collector import (
    FAILED_RUN_WINDOW,
    REPORT_LIMIT,
    FailedRun,
    ScheduledJobs,
    run_problem,
)
from pocket.store.groups import cancel_pending, discard_unsealed_transitions, queue_change
from pocket.store.models import Check, Incident, check_is

OPEN_INCIDENT_JOIN = and_(
    Incident.check_id == Check.id, Incident.closed_at.is_(None), Incident.event_key.is_(None)
)


async def open_incident(session: AsyncSession, check_id: str) -> Incident | None:
    return await session.scalar(
        select(Incident).where(
            Incident.check_id == check_id,
            Incident.closed_at.is_(None),
            Incident.event_key.is_(None),
        )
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
            session,
            policy,
            latest,
            now,
            "stable",
            status,
            f"State unchanged for {FLAP_WINDOW_MINUTES} min",
        )


async def observe(
    session: AsyncSession,
    policy: AlertSettings,
    check: Check,
    definition: BaseCheckDefinition,
    status: CheckStatus,
    summary: str,
    evidence: Evidence,
    now: datetime,
    *,
    stale_at: datetime | None = None,
    confirmed_at: datetime | None = None,
) -> None:
    """Observe the check while the caller holds its row lock."""
    if status != "ok":
        check.recovery_since = None
    was_flapping = check.flap_changed_at is not None
    if was_flapping:
        await update_flap(session, policy, check, status, now, confirmed_at or now)
    if (
        status == "probe-problem"
        or (status == "warn" and definition.drift_host is None)
        or (status == "stale" and isinstance(definition, CollectorRuleDefinition))
    ):
        return

    incident = await open_incident(session, check.id)
    if status == "ok":
        if incident is not None:
            await confirm_recovery(
                session, policy, check, definition, incident, summary, now, was_flapping
            )
        return
    if incident is None and not should_open(
        policy, check, definition, status, stale_at, confirmed_at
    ):
        return

    problem = (
        stale_problem(check.last_run_at)
        if status == "stale"
        else Problem(status=status, summary=summary, evidence=evidence)
    )
    if incident is not None:
        incident.last_problem = problem.model_dump(mode="json")
        return
    await open_or_flap(session, policy, check, definition, problem, now, was_flapping)


async def confirm_recovery(
    session: AsyncSession,
    policy: AlertSettings,
    check: Check,
    definition: BaseCheckDefinition,
    incident: Incident,
    summary: str,
    now: datetime,
    was_flapping: bool,
) -> None:
    if definition.timed_alerts:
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


def should_open(
    policy: AlertSettings,
    check: Check,
    definition: BaseCheckDefinition,
    status: ProblemStatus,
    stale_at: datetime | None,
    confirmed_at: datetime | None,
) -> bool:
    if (
        not isinstance(definition, ProbeCheckDefinition)
        or not definition.timed_alerts
        or not definition.ages_when_missing
    ):
        return True
    if status == "stale":
        assert stale_at is not None and confirmed_at is not None
        age = confirmed_at - stale_at
        misses = STALE_INTERVALS + age // timedelta(seconds=definition.interval_seconds)
    else:
        assert check.last_run_at is not None and check.failure_since is not None
        age = check.last_run_at - check.failure_since
        misses = check.consecutive_failures
    return misses >= definition.failures_to_fail and age >= policy.failure_duration(definition)


async def open_or_flap(
    session: AsyncSession,
    policy: AlertSettings,
    check: Check,
    definition: BaseCheckDefinition,
    problem: Problem,
    now: datetime,
    was_flapping: bool,
) -> None:
    snapshot = problem.model_dump(mode="json")
    incident = Incident(
        check_id=check.id,
        check_name=definition.name,
        severity=definition.severity,
        opened_at=now,
        first_problem=snapshot,
        last_problem=snapshot,
    )
    session.add(incident)
    await session.flush()
    if was_flapping:
        return
    if definition.timed_alerts:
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
            check.flap_status = problem.status
            await discard_unsealed_transitions(session, check.id)
            await queue_change(
                session,
                policy,
                incident,
                now,
                "flapping",
                problem.status,
                f"{FLAP_OPENS} incidents in {FLAP_WINDOW_MINUTES} min",
            )
            return
    await queue_change(session, policy, incident, now, "open", problem.status, problem.summary)


async def observe_failed_runs(
    session: AsyncSession,
    policy: AlertSettings,
    check: Check,
    definition: BaseCheckDefinition,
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
            check_is(WorkerProbeDefinition),
            elapsed >= STALE_INTERVALS * cast(Check.definition["interval_seconds"].astext, Integer),
        )
        .order_by(Check.id)
    )
    # The caller holds the installation lock, also required by check writers.
    for check in checks:
        definition = CHECK_DEFINITION.validate_python(check.definition)
        assert isinstance(definition, WorkerProbeDefinition)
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
