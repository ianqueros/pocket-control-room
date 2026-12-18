import asyncio
import logging
import time
from collections.abc import Callable
from datetime import datetime, timedelta

from pydantic import ValidationError
from sqlalchemy import case, delete, or_, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from pocket.domain.alerts import AlertSettings, Clock
from pocket.domain.check_status import BoardTime, current_status
from pocket.domain.checks import (
    WORKER_CHECK_ID,
    CanaryCheckDefinition,
    CheckDefinition,
    CheckStatus,
    CollectorCheckDefinition,
    CollectorRuleDefinition,
    Evidence,
    ProbeCheckDefinition,
    ResultSubmission,
    WorkerHealthDefinition,
    WorkerProbeDefinition,
)
from pocket.domain.collector import (
    BaselineCandidate,
    CollectorPayload,
    evaluate_rule,
    evidence_candidate,
)
from pocket.store.auth import prune_auth
from pocket.store.incidents import observe, observe_failed_runs
from pocket.store.models import Check, CheckResult, Downtime, Installation, check_is
from pocket.store.session import DATABASE_ERRORS

RESULT_RETENTION = timedelta(days=30)
RETENTION_SWEEP_SECONDS = 3600
HEARTBEAT_INTERVAL = timedelta(seconds=30)
CANARY_MAX_AGE = timedelta(seconds=30)
logger = logging.getLogger(__name__)


async def sync_catalog(
    session: AsyncSession, definitions: list[CheckDefinition], now: datetime
) -> None:
    await session.execute(
        update(Check)
        .where(Check.retired_at.is_(None), Check.id.not_in([item.id for item in definitions]))
        .values(retired_at=now)
    )
    if not definitions:
        return

    sync = insert(Check).values(
        [
            {"id": item.id, "definition": item.model_dump(mode="json"), "active_since": now}
            for item in sorted(definitions, key=lambda item: item.id)
        ]
    )
    await session.execute(
        sync.on_conflict_do_update(
            index_elements=[Check.id],
            set_={
                "definition": sync.excluded.definition,
                "retired_at": None,
                "active_since": case(
                    (Check.retired_at.is_not(None), sync.excluded.active_since),
                    else_=Check.active_since,
                ),
            },
            where=or_(
                Check.retired_at.is_not(None),
                Check.definition.is_distinct_from(sync.excluded.definition),
            ),
        )
    )


async def monitor_state(session: AsyncSession, *, lock: bool = False) -> Installation:
    state = await session.get(Installation, True, with_for_update=lock)
    assert state is not None  # Alembic creates the singleton.
    return state


def suspended_seconds() -> float:
    # Linux CLOCK_BOOTTIME includes suspend; CLOCK_MONOTONIC does not.
    return time.clock_gettime(time.CLOCK_BOOTTIME) - time.monotonic()


class MonitorClock:
    def __init__(self, clock: Clock, suspension_time: Callable[[], float]) -> None:
        self._clock = clock
        self._suspension_time = suspension_time
        self._offset = suspension_time()
        self._resumed_at: datetime | None = None

    def __call__(self) -> datetime:
        now = self._clock()
        offset = self._suspension_time()
        # The two system clocks are sampled separately; ignore tiny differences.
        if offset - self._offset >= 1:
            self._offset = offset
            self._resumed_at = now = self._clock()
        return now

    def pending_resume(self, state: Installation) -> datetime | None:
        resumed = self._resumed_at
        if resumed is not None and (
            state.server_started_at is None or resumed > state.server_started_at
        ):
            return resumed
        return None

    def board_time(self, state: Installation) -> BoardTime:
        now = self()
        resumed = self.pending_resume(state)
        return BoardTime(
            now,
            resumed or grace_start(state),
            resumed or state.server_started_at,
            None if resumed else state.worker_received_at,
        )

    def refresh_grace(self, state: Installation) -> datetime:
        """Apply pending resume under the installation row lock."""
        now = self()
        if resumed := self.pending_resume(state):
            state.server_started_at = resumed
            state.stale_grace_at = resumed
            state.worker_received_at = None
        return now


async def start_monitor(session: AsyncSession, state: Installation, now: datetime) -> None:
    if state.server_seen_at is not None and state.server_seen_at < now:
        session.add(Downtime(started_at=state.server_seen_at, ended_at=now))
    state.server_seen_at = now
    state.server_started_at = now
    state.stale_grace_at = now
    state.worker_received_at = None


async def watch_worker(
    session: AsyncSession,
    state: Installation,
    policy: AlertSettings,
    now: datetime,
    *,
    received: bool = False,
) -> datetime | None:
    """Update worker health and return recent progress usable for stale detection."""
    worker = await session.get(Check, WORKER_CHECK_ID)
    if worker is None or worker.retired_at is not None:
        return None
    definition = WorkerHealthDefinition.model_validate(worker.definition)
    grace_at = grace_start(state)
    if received:
        await worker_received(session, state, policy, worker, definition, now, grace_at)
        return now
    base = state.worker_received_at or grace_at
    check_gap = definition.stale_after
    worker_gap = max(check_gap, timedelta(minutes=5))
    if now - base >= worker_gap and (
        worker.last_status != "fail" or worker.flap_changed_at is not None
    ):
        summary = "Worker not reporting"
        evidence: Evidence = {
            "last_received_at": state.worker_received_at.isoformat()
            if state.worker_received_at
            else None
        }
        if worker.last_status != "fail":
            save_observation(session, worker, definition, "fail", summary, evidence, 0, now)
        await observe(session, policy, worker, definition, "fail", summary, evidence, now)
    if worker.last_status == "fail" or now - base >= check_gap:
        return None
    return state.worker_received_at


async def worker_received(
    session: AsyncSession,
    state: Installation,
    policy: AlertSettings,
    worker: Check,
    definition: WorkerHealthDefinition,
    now: datetime,
    grace_at: datetime,
) -> None:
    # Startup and resume have already started grace. Only a separate worker
    # outage restarts it, not the first post after the host returns.
    last_received = state.worker_received_at
    if (last_received is not None and now - last_received >= definition.stale_after) or (
        worker.last_status == "fail"
        and worker.last_run_at is not None
        and worker.last_run_at >= grace_at
    ):
        state.stale_grace_at = now
    state.worker_received_at = now
    if (
        worker.last_status == "ok"
        and worker.recovery_since is None
        and worker.flap_changed_at is None
    ):
        return
    summary = "Worker is reporting"
    ran_at = max(now, worker.last_run_at + timedelta(microseconds=1)) if worker.last_run_at else now
    save_observation(session, worker, definition, "ok", summary, {}, 0, ran_at)
    await observe(session, policy, worker, definition, "ok", summary, {}, now)


def grace_start(state: Installation) -> datetime:
    assert state.stale_grace_at is not None
    return state.stale_grace_at


async def prune_results(session: AsyncSession, now: datetime) -> None:
    await session.execute(delete(CheckResult).where(CheckResult.ran_at < now - RESULT_RETENTION))


async def maintain_retention(sessions: async_sessionmaker[AsyncSession], clock: Clock) -> None:
    while True:
        await asyncio.sleep(RETENTION_SWEEP_SECONDS)
        try:
            async with asyncio.timeout(10), sessions.begin() as session:
                now = clock()
                await prune_results(session, now)
                await prune_auth(session, now)
        except DATABASE_ERRORS:
            logger.exception("Could not prune expired check results and authentication state")


class CheckNotActive(Exception):
    pass


class NonIncreasingRunTime(Exception):
    pass


async def lock_check(session: AsyncSession, check_id: str) -> Check:
    check = await session.scalar(
        select(Check).where(Check.id == check_id, Check.retired_at.is_(None)).with_for_update()
    )
    if check is None:
        raise CheckNotActive
    return check


def save_observation(
    session: AsyncSession,
    check: Check,
    definition: ProbeCheckDefinition,
    raw_status: CheckStatus,
    summary: str,
    evidence: Evidence,
    duration_ms: int,
    ran_at: datetime,
    *,
    probe_problem: bool = False,
) -> None:
    if check.last_run_at is not None and ran_at - check.last_run_at >= definition.stale_after:
        check.consecutive_failures = 0
        check.failure_since = None
        check.recovery_since = None
        check.flap_status = None
    effective: CheckStatus = "probe-problem" if probe_problem else raw_status
    if raw_status == "fail" and not probe_problem:
        if check.failure_since is None:
            check.failure_since = ran_at
            check.consecutive_failures = 0
        check.consecutive_failures += 1
        if check.consecutive_failures < definition.failures_to_fail:
            effective = "warn"
    else:
        check.consecutive_failures = 0
        check.failure_since = None

    check.last_status = effective
    check.last_run_at = ran_at
    session.add(
        CheckResult(
            check_id=check.id,
            ran_at=ran_at,
            status=effective,
            probe_status=raw_status,
            summary=summary,
            evidence=evidence,
            duration_ms=duration_ms,
        )
    )


async def record_result(
    session: AsyncSession,
    check: Check,
    definition: WorkerProbeDefinition,
    result: ResultSubmission,
    policy: AlertSettings,
    now: datetime,
    state: Installation,
) -> None:
    if check.last_run_at is not None and result.ran_at <= check.last_run_at:
        raise NonIncreasingRunTime
    await watch_worker(session, state, policy, now, received=True)
    probe_status: CheckStatus = result.status
    summary = result.summary
    if isinstance(definition, CollectorCheckDefinition):
        payload = None
        if result.status == "ok":
            try:
                payload = CollectorPayload.model_validate(result.evidence)
            except ValidationError:
                summary = "Invalid collector JSON: expected the host report"
        unavailable = await record_derived(
            session, check, result, payload, policy, now, grace_start(state)
        )
        if payload is None or unavailable:
            probe_status = "fail"
            if unavailable and payload is not None:
                summary = "Collector data unavailable: " + ", ".join(unavailable)
    probe_problem = False
    verdict = result.canary
    if (
        result.status == "fail"
        and verdict is not None
        and verdict.status == "fail"
        and definition.canary_sensitive
        and verdict.ran_at >= result.ran_at - CANARY_MAX_AGE
    ):
        canary = await session.scalar(
            select(Check.id).where(
                Check.id == verdict.check_id,
                Check.retired_at.is_(None),
                check_is(CanaryCheckDefinition),
            )
        )
        if canary is not None:
            probe_problem = True
            summary = f"{verdict.summary}: {summary}"[:1024]
    save_observation(
        session,
        check,
        definition,
        probe_status,
        summary,
        result.evidence,
        result.duration_ms,
        result.ran_at,
        probe_problem=probe_problem,
    )
    if current_status(check, definition, now, grace_start(state)) != "stale":
        await observe(
            session,
            policy,
            check,
            definition,
            "probe-problem" if probe_problem else probe_status,
            summary,
            result.evidence,
            now,
        )


async def record_derived(
    session: AsyncSession,
    source: Check,
    result: ResultSubmission,
    payload: CollectorPayload | None,
    policy: AlertSettings,
    now: datetime,
    grace_at: datetime,
) -> list[str]:
    checks = await session.scalars(
        select(Check)
        .where(
            Check.retired_at.is_(None),
            check_is(CollectorRuleDefinition),
            Check.definition["target"].astext == source.id,
            Check.definition["drift_host"].astext.is_(None),
        )
        .order_by(Check.id)
        .with_for_update()
    )
    unavailable = []
    for check in checks:
        if check.last_run_at is not None and result.ran_at <= check.last_run_at:
            # Baseline approval may have happened after this sample was taken.
            continue
        definition = CollectorRuleDefinition.model_validate(check.definition)
        if payload is None:
            save_observation(
                session,
                check,
                definition,
                "stale",
                "Collector did not provide a host report",
                {"collector": source.id},
                result.duration_ms,
                result.ran_at,
            )
            await observe(session, policy, check, definition, "stale", "", {}, now)
            continue
        rule = evaluate_rule(definition, payload, check.baseline)
        if rule.good_baseline is not None:
            check.baseline = rule.good_baseline
        save_observation(
            session,
            check,
            definition,
            rule.status,
            rule.summary,
            rule.evidence,
            result.duration_ms,
            result.ran_at,
        )
        if rule.status == "stale":
            await observe(session, policy, check, definition, "stale", "", {}, now)
            unavailable.append(definition.name)
        elif rule.scheduled_jobs is not None:
            await observe_failed_runs(session, policy, check, definition, rule.scheduled_jobs, now)
        elif current_status(check, definition, now, grace_at) != "stale":
            await observe(
                session,
                policy,
                check,
                definition,
                rule.status,
                rule.summary,
                rule.evidence,
                now,
            )
    return unavailable


async def baseline_run(
    session: AsyncSession,
    check: Check,
    definition: CollectorRuleDefinition,
    now: datetime,
    grace_at: datetime,
) -> CheckResult | None:
    if (
        check.retired_at is not None
        or definition.rule != "users"
        or current_status(check, definition, now, grace_at) != "fail"
    ):
        return None
    return await session.get(CheckResult, (check.id, check.last_run_at))


async def approve_baseline(
    session: AsyncSession,
    check: Check,
    definition: CollectorRuleDefinition,
    revision: str,
    policy: AlertSettings,
    now: datetime,
    grace_at: datetime,
) -> bool:
    latest = await baseline_run(session, check, definition, now, grace_at)
    if latest is None:
        return False
    candidate: BaselineCandidate | None = evidence_candidate(latest.evidence)
    if candidate is None or candidate.revision != revision:
        return False
    baseline = latest.evidence["snapshot"]
    assert isinstance(baseline, dict)
    check.baseline = baseline
    evidence: Evidence = {"snapshot": baseline, "accepted": True}
    summary = "Users and authorized keys baseline accepted"
    ran_at = max(now, latest.ran_at + timedelta(microseconds=1))
    save_observation(session, check, definition, "ok", summary, evidence, 0, ran_at)
    await observe(session, policy, check, definition, "ok", summary, evidence, now)
    return True
