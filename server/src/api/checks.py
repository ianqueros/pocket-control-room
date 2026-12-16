from datetime import UTC, datetime, timedelta
from typing import Annotated

from fastapi import APIRouter, HTTPException, Query, Request, status
from pydantic import ValidationError
from sqlalchemy import and_, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from api.core.auth import reporter_host, single_header
from shared.core.alerts import AlertSettings, IncidentView
from shared.core.checks import (
    BOARD_STATUS_RANK,
    CHECK_DEFINITION,
    MAX_COLLECTOR_BYTES,
    MAX_EVIDENCE_BYTES,
    BoardStatus,
    CheckDetail,
    CheckGroup,
    ChecksOverview,
    CheckSummary,
    ProbeCheckDefinition,
    ReportCheckDefinition,
    ReportCheckSummary,
    ReportHistory,
    ReportSubmission,
    ResultHistory,
    ResultSubmission,
    WorkerCheck,
)
from shared.core.collector import BaselineCandidate, evidence_candidate
from shared.core.database.checks import (
    RESULT_RETENTION,
    CheckNotActive,
    MonitorClock,
    NonIncreasingRunTime,
    approve_baseline,
    baseline_run,
    grace_start,
    lock_check,
    monitor_state,
    record_result,
)
from shared.core.database.drift import ManifestFeed, record_collector_drift, record_drift_sample
from shared.core.database.groups import seal_due_groups
from shared.core.database.incidents import OPEN_INCIDENT_JOIN, board_status, incident_views
from shared.core.database.models import Check, CheckResult, Incident
from shared.core.database.reports import record_report, report_state
from shared.core.deployed_files import DriftFiles

MAX_RESULT_BYTES = 32 * 1024
MAX_COLLECTOR_RESULT_BYTES = 256 * 1024
CLOCK_SKEW = timedelta(seconds=30)


class CheckWithIncidents(CheckDetail):
    incidents: list[IncidentView]
    baseline_candidate: BaselineCandidate | None


async def read_result(request: Request, limit: int) -> bytearray:
    body = bytearray()
    async for chunk in request.stream():
        if len(body) + len(chunk) > limit:
            raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "Check result is too large")
        body.extend(chunk)
    return body


def parse_result(body: bytearray, definition: ProbeCheckDefinition) -> ResultSubmission:
    collector = definition.type == "collector"
    if not collector and len(body) > MAX_RESULT_BYTES:
        raise HTTPException(status.HTTP_413_CONTENT_TOO_LARGE, "Check result is too large")
    limit = MAX_COLLECTOR_BYTES if collector else MAX_EVIDENCE_BYTES
    try:
        return ResultSubmission.model_validate_json(body, context=limit)
    except ValidationError as error:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT, "Invalid check result"
        ) from error


def parse_cursor(value: str) -> datetime:
    try:
        parsed = datetime.fromisoformat(value)
        if "T" not in value or parsed.tzinfo is None:
            raise ValueError
        return parsed.astimezone(UTC)
    except (ValueError, OverflowError) as error:
        raise HTTPException(
            status.HTTP_422_UNPROCESSABLE_CONTENT, "before must be an ISO timestamp with a timezone"
        ) from error


def checks_router(
    sessions: async_sessionmaker[AsyncSession],
    policy: AlertSettings,
    clock: MonitorClock,
    report_token_hashes: dict[str, bytes],
    manifest: ManifestFeed,
) -> APIRouter:
    router = APIRouter()

    @router.get("/internal/worker/checks")
    async def worker_checks() -> list[WorkerCheck]:
        async with sessions() as session:
            rows = await session.execute(
                select(Check.definition, Check.last_run_at)
                .where(
                    Check.retired_at.is_(None),
                    Check.definition["type"].astext.not_in(("collector-rule", "worker", "report")),
                )
                .order_by(Check.id)
            )
        return [
            WorkerCheck.model_validate({**definition, "last_run_at": last_run_at})
            for definition, last_run_at in rows
        ]

    @router.post(
        "/internal/worker/checks/{check_id}/results", status_code=status.HTTP_204_NO_CONTENT
    )
    async def worker_result(check_id: str, request: Request) -> None:
        body = await read_result(request, MAX_COLLECTOR_RESULT_BYTES)
        try:
            async with sessions.begin() as session:
                state = await monitor_state(session, lock=True)
                check = await lock_check(session, check_id)
                definition = CHECK_DEFINITION.validate_python(check.definition)
                if isinstance(definition, ReportCheckDefinition) or definition.type in (
                    "collector-rule",
                    "worker",
                ):
                    raise CheckNotActive
                result = parse_result(body, definition)
                now = clock.refresh_grace(state)
                if not now - RESULT_RETENTION <= result.ran_at <= now + CLOCK_SKEW:
                    raise HTTPException(
                        status.HTTP_422_UNPROCESSABLE_CONTENT, "Run time is out of bounds"
                    )
                await seal_due_groups(session, policy, now)
                await record_result(session, check, definition, result, policy, now, state)
                if definition.type == "collector" and result.status == "ok":
                    await record_collector_drift(session, policy, manifest, check.id, result, now)
        except CheckNotActive as error:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Check not found") from error
        except NonIncreasingRunTime as error:
            raise HTTPException(status.HTTP_409_CONFLICT, "Run time must increase") from error

    @router.post("/api/reports/{check_id}", status_code=status.HTTP_204_NO_CONTENT)
    async def submit_report(check_id: str, request: Request) -> None:
        host = reporter_host(request.scope, report_token_hashes)
        if host is None:
            raise HTTPException(
                status.HTTP_401_UNAUTHORIZED,
                "Unauthorized",
                headers={"WWW-Authenticate": "Bearer"},
            )
        body = await read_result(request, MAX_RESULT_BYTES)
        try:
            async with sessions.begin() as session:
                state = await monitor_state(session, lock=True)
                check = await lock_check(session, check_id)
                definition = CHECK_DEFINITION.validate_python(check.definition)
                if not isinstance(definition, ReportCheckDefinition):
                    raise CheckNotActive
                if definition.report_host != host:
                    raise HTTPException(status.HTTP_403_FORBIDDEN, "Forbidden")
                try:
                    report = ReportSubmission.model_validate_json(
                        body, context=MAX_RESULT_BYTES if definition.drift_host else None
                    )
                    drift = (
                        DriftFiles.model_validate(report.evidence)
                        if definition.drift_host
                        else None
                    )
                except ValidationError as error:
                    raise HTTPException(
                        status.HTTP_422_UNPROCESSABLE_CONTENT, "Invalid run report"
                    ) from error
                now = clock.refresh_grace(state)
                if report.started_at < now - RESULT_RETENTION or report.ended_at > now + CLOCK_SKEW:
                    raise HTTPException(
                        status.HTTP_422_UNPROCESSABLE_CONTENT, "Run time is out of bounds"
                    )
                if drift is not None:
                    assert definition.drift_host is not None
                    await seal_due_groups(session, policy, now)
                    await record_drift_sample(
                        session,
                        policy,
                        check,
                        definition,
                        manifest.host(definition.drift_host),
                        drift,
                        report.ended_at,
                        now,
                    )
                else:
                    await record_report(session, check, definition, report, policy, now)
        except CheckNotActive as error:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Check not found") from error

    @router.get("/api/checks")
    async def checks_overview() -> ChecksOverview:
        async with sessions() as session:
            state = await monitor_state(session)
            now = clock()
            resumed_at = clock.pending_resume(state)
            grace_at = resumed_at or grace_start(state)
            rows = await session.execute(
                select(Check, CheckResult.summary, Incident.last_problem["status"].astext)
                .outerjoin(
                    CheckResult,
                    and_(
                        CheckResult.check_id == Check.id,
                        CheckResult.ran_at == Check.last_run_at,
                        CheckResult.ran_at >= now - RESULT_RETENTION,
                    ),
                )
                .outerjoin(Incident, OPEN_INCIDENT_JOIN)
                .where(Check.retired_at.is_(None))
                .order_by(Check.id)
            )
        grouped: dict[str, list[CheckSummary | ReportCheckSummary]] = {}
        for check, summary, incident_status in rows:
            definition = CHECK_DEFINITION.validate_python(check.definition)
            item: CheckSummary
            if definition.drift_host is not None:
                item = CheckSummary(
                    id=check.id,
                    name=definition.name,
                    status=check.last_status or "stale",
                    summary=summary,
                    last_run_at=check.last_run_at,
                    manifest_available=manifest.host(definition.drift_host) is not None,
                )
            elif isinstance(definition, ReportCheckDefinition):
                report_status, last_error = report_state(
                    check, definition, now, resumed_at or state.server_started_at
                )
                item = ReportCheckSummary(
                    id=check.id,
                    name=definition.name,
                    status=report_status,
                    summary=summary,
                    last_run_at=check.last_run_at,
                    last_success_at=check.report_last_success_at,
                    last_error=last_error,
                )
            else:
                check_status, pending_since = board_status(
                    check,
                    definition,
                    now,
                    grace_at,
                    None if resumed_at else state.worker_received_at,
                    incident_status,
                )
                item = CheckSummary(
                    id=check.id,
                    name=definition.name,
                    status=check_status,
                    pending_since=pending_since,
                    summary=summary,
                    last_run_at=check.last_run_at,
                )
            grouped.setdefault(definition.group, []).append(item)
        groups = [
            CheckGroup(
                name=name,
                status=max(
                    (item.status for item in grouped[name]), key=BOARD_STATUS_RANK.__getitem__
                ),
                checks=grouped[name],
            )
            for name in sorted(grouped)
        ]
        return ChecksOverview(
            status=max(
                ("ok" if group.status == "pending" else group.status for group in groups),
                key=BOARD_STATUS_RANK.__getitem__,
                default=None,
            ),
            groups=groups,
        )

    @router.get("/api/checks/{check_id}")
    async def check_detail(
        check_id: str,
        limit: Annotated[int, Query(ge=1, le=200)] = 100,
        before: Annotated[str | None, Query(max_length=40)] = None,
    ) -> CheckWithIncidents:
        cursor = parse_cursor(before) if before is not None else None
        async with sessions() as session:
            state = await monitor_state(session)
            now = clock()
            resumed_at = clock.pending_resume(state)
            grace_at = resumed_at or grace_start(state)
            check = await session.get(Check, check_id)
            if check is None:
                raise HTTPException(status.HTTP_404_NOT_FOUND, "Check not found")
            definition = CHECK_DEFINITION.validate_python(check.definition)
            history: list[ResultHistory | ReportHistory] = []
            if check.last_run_at is not None:
                results = select(CheckResult).where(
                    CheckResult.check_id == check_id,
                    CheckResult.ran_at >= now - RESULT_RETENTION,
                    CheckResult.ran_at <= check.last_run_at,
                )
                if cursor is not None:
                    results = results.where(CheckResult.ran_at < cursor)
                rows = await session.scalars(
                    results.order_by(CheckResult.ran_at.desc()).limit(limit)
                )
                history = [
                    ResultHistory.model_validate(row)
                    if row.started_at is None
                    else ReportHistory.model_validate(row)
                    for row in rows
                ]
            incidents = await incident_views(session, check_id)
            candidate = None
            pending_since = None
            check_status: BoardStatus
            if definition.drift_host is not None:
                check_status = check.last_status or "stale"
            elif isinstance(definition, ReportCheckDefinition):
                check_status, _ = report_state(
                    check, definition, now, resumed_at or state.server_started_at
                )
            else:
                incident_status = next(
                    (
                        item.last_problem.status
                        for item in incidents
                        if item.closed_at is None and item.event_key is None
                    ),
                    None,
                )
                check_status, pending_since = board_status(
                    check,
                    definition,
                    now,
                    grace_at,
                    None if resumed_at else state.worker_received_at,
                    incident_status,
                )
                latest = await baseline_run(session, check, definition, now, grace_at)
                if latest is not None:
                    candidate = evidence_candidate(latest.evidence)
        return CheckWithIncidents(
            definition=definition,
            status=check_status,
            pending_since=pending_since,
            history=history,
            manifest_available=(
                manifest.host(definition.drift_host) is not None
                if definition.drift_host is not None
                else None
            ),
            incidents=incidents,
            baseline_candidate=candidate,
        )

    @router.post("/api/checks/{check_id}/baseline")
    async def accept_baseline(
        check_id: str,
        revision: Annotated[str, Query(pattern=r"^[0-9a-f]{64}$")],
        request: Request,
    ) -> dict[str, bool]:
        if single_header(request.scope, b"x-pocket-intent") != b"accept-baseline":
            raise HTTPException(status.HTTP_403_FORBIDDEN, "Missing accept-baseline intent")
        try:
            async with sessions.begin() as session:
                state = await monitor_state(session, lock=True)
                check = await lock_check(session, check_id)
                definition = CHECK_DEFINITION.validate_python(check.definition)
                if isinstance(definition, ReportCheckDefinition) or definition.rule != "users":
                    raise CheckNotActive
                now = clock.refresh_grace(state)
                await seal_due_groups(session, policy, now)
                if not await approve_baseline(
                    session, check, definition, revision, policy, now, grace_start(state)
                ):
                    raise HTTPException(
                        status.HTTP_409_CONFLICT, "Baseline candidate is not current"
                    )
        except CheckNotActive as error:
            raise HTTPException(status.HTTP_404_NOT_FOUND, "Check not found") from error
        return {"accepted": True}

    return router
