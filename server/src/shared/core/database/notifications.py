from collections.abc import Iterable
from datetime import datetime, timedelta
from uuid import UUID, uuid4

from sqlalchemy import and_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from shared.core.alerts import CHANNELS, Channel, ChannelState, Event
from shared.core.database.models import AlertChange, Delivery, DeliveryFailure


def enqueue(
    session: AsyncSession,
    event: Event,
    subject: str,
    messages: Iterable[tuple[Channel, str]],
    available_at: datetime,
    *,
    defer_in_quiet: bool = False,
) -> UUID:
    event_id = uuid4()
    session.add_all(
        Delivery(
            event_id=event_id,
            event=event,
            channel=channel,
            subject=subject,
            message=message,
            available_at=available_at,
            defer_in_quiet=defer_in_quiet,
        )
        for channel, message in messages
    )
    return event_id


async def claim(
    session: AsyncSession, channel: Channel, now: datetime, *, quiet: bool
) -> Delivery | None:
    prior = aliased(Delivery)
    blocked = (
        select(prior.id)
        .where(
            prior.incident_id == Delivery.incident_id,
            prior.channel == Delivery.channel,
            prior.id < Delivery.id,
            prior.sent_at.is_(None),
            prior.canceled_at.is_(None),
        )
        .exists()
    )
    own = aliased(AlertChange)
    previous = aliased(AlertChange)
    group_blocked = (
        select(own.id)
        .join(
            prior,
            and_(
                prior.channel == Delivery.channel,
                prior.id < Delivery.id,
                prior.sent_at.is_(None),
                prior.canceled_at.is_(None),
            ),
        )
        .outerjoin(
            previous,
            and_(
                previous.delivery_event_id == prior.event_id,
                previous.incident_id == own.incident_id,
                previous.kind == "open",
            ),
        )
        .where(
            own.delivery_event_id == Delivery.event_id,
            own.kind.in_(("recovery", "reminder")),
            or_(
                previous.id.is_not(None),
                and_(prior.incident_id == own.incident_id, prior.event == "open"),
            ),
        )
        .exists()
    )
    query = select(Delivery).where(
        Delivery.channel == channel,
        Delivery.available_at <= now,
        Delivery.sent_at.is_(None),
        Delivery.canceled_at.is_(None),
        ~blocked,
        ~group_blocked,
    )
    if quiet:
        query = query.where(Delivery.defer_in_quiet.is_(False))
    return await session.scalar(
        query.order_by(Delivery.available_at, Delivery.id)
        .limit(1)
        .with_for_update(skip_locked=True)
    )


def save_attempt(
    session: AsyncSession, delivery: Delivery, now: datetime, error: str | None
) -> None:
    delivery.attempts += 1
    delivery.last_error = error
    if error is None:
        delivery.sent_at = now
    else:
        delay = min(3600, 30 * 2 ** min(delivery.attempts - 1, 7))
        delivery.available_at = now + timedelta(seconds=delay)
        session.add(
            DeliveryFailure(
                delivery_id=delivery.id,
                channel=delivery.channel,
                failed_at=now,
                attempt=delivery.attempts,
                error=error,
            )
        )


async def channel_states(session: AsyncSession) -> list[ChannelState]:
    states = []
    for channel in CHANNELS:
        sent = (
            select(Delivery.sent_at)
            .where(Delivery.channel == channel, Delivery.sent_at.is_not(None))
            .order_by(Delivery.sent_at.desc())
            .limit(1)
        )
        sent_at = await session.scalar(sent)
        grouped_at = await session.scalar(sent.where(Delivery.event == "group"))
        last_failure = await session.scalar(
            select(DeliveryFailure)
            .where(DeliveryFailure.channel == channel)
            .order_by(
                DeliveryFailure.failed_at.desc(),
                DeliveryFailure.delivery_id.desc(),
                DeliveryFailure.attempt.desc(),
            )
            .limit(1)
        )
        states.append(
            ChannelState(
                channel=channel,
                last_sent_at=sent_at,
                last_grouped_at=grouped_at,
                last_error_at=last_failure.failed_at if last_failure else None,
                last_error=last_failure.error if last_failure else None,
            )
        )
    return states
