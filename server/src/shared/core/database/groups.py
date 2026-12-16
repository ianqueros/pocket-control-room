from collections import Counter
from datetime import datetime, timedelta
from itertools import groupby

from sqlalchemy import delete, select, update
from sqlalchemy.ext.asyncio import AsyncSession

from shared.core.alerts import (
    STATUS_TEXT,
    AlertSettings,
    ChangeKind,
    Problem,
    duration_text,
    short,
)
from shared.core.checks import CheckStatus, Severity
from shared.core.database.models import AlertChange, Check, Delivery, Incident, Installation
from shared.core.database.notifications import enqueue

WINDOW = timedelta(minutes=2)
REMINDER_INTERVAL = timedelta(hours=24)
SEVERITY_ORDER: tuple[Severity, ...] = ("high", "medium", "low")
SECTIONS: tuple[tuple[ChangeKind, str], ...] = (
    ("open", "Opened"),
    ("recovery", "Recovered"),
    ("flapping", "Flapping"),
    ("stable", "Stable again"),
    ("reminder", "Still open"),
)


async def queue_change(
    session: AsyncSession,
    policy: AlertSettings,
    incident: Incident,
    now: datetime,
    kind: ChangeKind,
    status: CheckStatus,
    summary: str,
) -> None:
    # All callers hold the installation row lock, shared with the batch creator.
    if incident.severity == "low":
        return
    state = await session.get(Installation, True)
    assert state is not None
    high = incident.severity == "high"
    release = now if high else policy.quiet_release(now)
    if release == now:
        if state.alert_window_at is None or state.alert_window_at <= now:
            state.alert_window_at = now + WINDOW
        due = state.alert_window_at
        release = due if high else policy.quiet_release(due)
    else:
        due = now
    if kind == "open" and release > due:
        incident.quiet_until = release
    session.add(
        AlertChange(
            incident_id=incident.id, kind=kind, status=status, summary=summary, due_at=release
        )
    )


async def cancel_pending(
    session: AsyncSession, incident: Incident, now: datetime, *, cancel_open: bool = True
) -> bool:
    """Cancel changes not sealed into a delivery. Return whether the open was silent."""
    kinds = ("open", "reminder") if cancel_open else ("reminder",)
    discarded = await session.scalars(
        delete(AlertChange)
        .where(
            AlertChange.incident_id == incident.id,
            AlertChange.kind.in_(kinds),
            AlertChange.delivery_event_id.is_(None),
        )
        .returning(AlertChange.kind)
    )
    quiet = cancel_open and incident.quiet_until is not None and now < incident.quiet_until
    # Individual deliveries from before grouping can still be pending after an upgrade.
    await session.execute(
        update(Delivery)
        .where(
            Delivery.incident_id == incident.id,
            Delivery.event.in_(kinds if quiet else ("reminder",)),
            Delivery.sent_at.is_(None),
            Delivery.canceled_at.is_(None),
        )
        .values(canceled_at=now)
    )
    incident.quiet_suppressed = quiet
    return quiet or "open" in discarded.all()


async def discard_unsealed_transitions(session: AsyncSession, check_id: str) -> None:
    await session.execute(
        delete(AlertChange).where(
            AlertChange.incident_id.in_(select(Incident.id).where(Incident.check_id == check_id)),
            AlertChange.kind.in_(("open", "recovery", "reminder")),
            AlertChange.delivery_event_id.is_(None),
        )
    )


def item_text(change: AlertChange, incident: Incident) -> str:
    duration = ""
    if change.kind == "recovery":
        assert incident.closed_at is not None
        duration = f" after {duration_text(incident.closed_at - incident.opened_at)}"
    return (
        f"- [{incident.severity}] {short(incident.check_name)} "
        f"({STATUS_TEXT[change.status]}{duration}): {short(change.summary)}"
    )


def render_group(
    items: list[tuple[AlertChange, Incident]], policy: AlertSettings
) -> tuple[str, str, str]:
    subject = "Pocket alerts"
    telegram = [subject]
    email = [subject]
    counts = [subject]
    items.sort(
        key=lambda row: (SEVERITY_ORDER.index(row[1].severity), row[1].check_name, row[1].id)
    )
    for kind, label in SECTIONS:
        lines = [(change, incident) for change, incident in items if change.kind == kind]
        if not lines:
            continue
        heading = f"{label} ({len(lines)})"
        telegram.append(heading)
        email.extend(("", heading))
        by_severity = Counter(incident.severity for _, incident in lines)
        counts.append(
            f"{heading}: "
            + ", ".join(f"{by_severity[s]} {s}" for s in SEVERITY_ORDER if by_severity[s])
        )
        for change, incident in lines:
            line = item_text(change, incident)
            telegram.append(line)
            email.extend((line, f"  {policy.link(incident.check_id)}"))
    telegram.append(policy.link(items[0][1].check_id if len(items) == 1 else None))
    message = "\n".join(telegram)
    if len(telegram) > 20 or len(message) > 4096:
        message = "\n".join((*counts, policy.link()))
    return subject, message, "\n".join(email)


async def seal_due_groups(session: AsyncSession, policy: AlertSettings, now: datetime) -> None:
    """Seal each due window atomically with its immutable channel deliveries."""
    rows = await session.execute(
        select(AlertChange, Incident)
        .join(Incident, Incident.id == AlertChange.incident_id)
        .where(AlertChange.delivery_event_id.is_(None), AlertChange.due_at <= now)
        .order_by(AlertChange.due_at)
    )
    release = policy.quiet_release(now)
    for due, window in groupby(rows.tuples(), key=lambda row: row[0].due_at):
        eligible = []
        for change, incident in window:
            if release > now and incident.severity != "high":
                # An overdue daytime window can first be processed at night after a restart.
                change.due_at = release
                if change.kind == "open":
                    incident.quiet_until = release
            else:
                eligible.append((change, incident))
        if eligible:
            subject, telegram, email = render_group(eligible, policy)
            event_id = enqueue(
                session,
                "group",
                subject,
                (("telegram", telegram), ("email", email)),
                due,
                defer_in_quiet=all(incident.severity != "high" for _, incident in eligible),
            )
            for change, _ in eligible:
                change.delivery_event_id = event_id
    # A recovery in this transaction must see that its open has already been sealed.
    await session.flush()


async def schedule_reminders(
    session: AsyncSession, policy: AlertSettings, state: Installation, now: datetime
) -> None:
    if state.next_reminder_at is not None and state.next_reminder_at > now:
        return
    opened = (
        await session.scalars(
            select(Incident)
            .join(Check, Check.id == Incident.check_id)
            .where(
                Check.retired_at.is_(None),
                Check.flap_changed_at.is_(None),
                Incident.closed_at.is_(None),
                Incident.severity != "low",
            )
            .order_by(Incident.opened_at, Incident.id)
        )
    ).all()
    if not opened:
        state.next_reminder_at = None
        return
    due = state.next_reminder_at or opened[0].opened_at + REMINDER_INTERVAL
    if due > now:
        state.next_reminder_at = due
        return
    state.next_reminder_at = now + REMINDER_INTERVAL
    for incident in opened:
        problem = Problem.model_validate(incident.last_problem)
        await queue_change(
            session, policy, incident, now, "reminder", problem.status, problem.summary
        )
