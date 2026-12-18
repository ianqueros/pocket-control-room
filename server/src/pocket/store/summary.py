from datetime import datetime, timedelta
from zoneinfo import ZoneInfo

from sqlalchemy import and_, delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from pocket.domain.alerts import STATUS_TEXT, AlertSettings, Problem, duration_text, short
from pocket.domain.check_status import BoardTime, check_status
from pocket.domain.checks import BOARD_STATUS_RANK, CHECK_DEFINITION, BoardStatus
from pocket.store.checks import grace_start
from pocket.store.incidents import OPEN_INCIDENT_JOIN
from pocket.store.models import Check, CheckResult, Downtime, Incident, Installation
from pocket.store.notifications import enqueue


def incident_line(incident: Incident, policy: AlertSettings, now: datetime) -> str:
    problem = Problem.model_validate(incident.last_problem)
    duration = duration_text((incident.closed_at or now) - incident.opened_at)
    state = "open" if incident.closed_at is None else "recovered"
    if incident.quiet_suppressed:
        state += ", quiet hours"
    return (
        f"- {short(incident.check_name)}: {STATUS_TEXT[problem.status]} ({state}, {duration}). "
        f"{short(problem.summary)}\n  {policy.link(incident.check_id)}"
    )


async def summary_message(
    session: AsyncSession, policy: AlertSettings, now: datetime, state: Installation
) -> tuple[str, str]:
    checks = await session.execute(
        select(Check, CheckResult.summary, Incident.last_problem["status"].astext)
        .outerjoin(
            CheckResult,
            and_(CheckResult.check_id == Check.id, CheckResult.ran_at == Check.last_run_at),
        )
        .outerjoin(Incident, OPEN_INCIDENT_JOIN)
        .where(Check.retired_at.is_(None))
        .order_by(Check.id)
    )
    overall: BoardStatus | None = None
    warnings: list[str] = []
    time = BoardTime(now, grace_start(state), state.server_started_at, state.worker_received_at)
    for check, summary, incident_status in checks:
        definition = CHECK_DEFINITION.validate_python(check.definition)
        status = check_status(check, definition, time, incident_status).status
        if status == "pending":
            status = "ok"
        if overall is None or BOARD_STATUS_RANK[status] > BOARD_STATUS_RANK[overall]:
            overall = status
        if status == "warn":
            warnings.append(
                f"- {short(definition.name)}: {short(summary or 'Warning')}\n"
                f"  {policy.link(check.id)}"
            )

    opened = await session.scalars(
        select(Incident)
        .join(Check, Check.id == Incident.check_id)
        .where(Check.retired_at.is_(None), Incident.closed_at.is_(None))
        .order_by(Incident.opened_at.desc(), Incident.id.desc())
    )
    closed = await session.scalars(
        select(Incident)
        .where(Incident.closed_at.is_not(None), Incident.closed_at >= now - timedelta(hours=24))
        .where(Incident.event_key.is_(None))
        .order_by(Incident.closed_at.desc(), Incident.id.desc())
    )
    overall_text = STATUS_TEXT[overall] if overall is not None else "No checks configured"
    headline = f"Pocket daily status: {overall_text}"
    sections = [headline, policy.link()]
    for title, lines in (
        ("Open incidents", [incident_line(item, policy, now) for item in opened]),
        ("Recovered in the last 24 hours", [incident_line(item, policy, now) for item in closed]),
        ("Warnings", warnings),
    ):
        sections.append(f"{title}\n" + ("\n".join(lines) if lines else "None"))
    downtimes = await session.execute(
        delete(Downtime)
        .where(Downtime.ended_at <= now)
        .returning(Downtime.started_at, Downtime.ended_at)
    )
    zone = ZoneInfo(policy.timezone)
    for start, end in sorted(downtimes):
        sections.append(
            f"Pocket was not running from {start.astimezone(zone):%Y-%m-%d %H:%M %Z}"
            f" to {end.astimezone(zone):%Y-%m-%d %H:%M %Z}"
        )
    return headline, "\n\n".join(sections)


async def schedule_summary(
    session: AsyncSession, policy: AlertSettings, now: datetime, installation: Installation
) -> None:
    slot = policy.summary_slot(now)
    today = slot.date()
    if installation.summary_day is None:
        # Do not send a catch-up for a time before alerting was installed.
        installation.summary_day = today if now > slot else today - timedelta(days=1)
    if now < slot or installation.summary_day >= today:
        return
    await session.flush()
    installation.summary_day = today
    headline, email = await summary_message(session, policy, now, installation)
    enqueue(session, "summary", headline, (("telegram", headline), ("email", email)), now)
