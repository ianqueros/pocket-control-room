import asyncio
import logging

from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from pocket.domain.alerts import AlertSettings, Channel, Clock
from pocket.domain.delivery import AlertTransport
from pocket.store.checks import (
    HEARTBEAT_INTERVAL,
    MonitorClock,
    grace_start,
    monitor_state,
    watch_worker,
)
from pocket.store.groups import schedule_reminders, seal_due_groups
from pocket.store.incidents import maintain_incidents
from pocket.store.notifications import claim, save_attempt
from pocket.store.reports import maintain_reports
from pocket.store.session import DATABASE_ERRORS
from pocket.store.summary import schedule_summary

logger = logging.getLogger(__name__)


async def maintain_alerts(
    sessions: async_sessionmaker[AsyncSession],
    policy: AlertSettings,
    clock: MonitorClock,
    poll_seconds: float,
) -> None:
    while True:
        try:
            async with asyncio.timeout(10), sessions.begin() as session:
                state = await monitor_state(session, lock=True)
                now = clock.refresh_grace(state)
                if state.server_seen_at is None or now - state.server_seen_at >= HEARTBEAT_INTERVAL:
                    state.server_seen_at = now
                await seal_due_groups(session, policy, now)
                progress = await watch_worker(session, state, policy, now)
                await maintain_incidents(
                    session, policy, now, grace_start(state), worker_progress_at=progress
                )
                await maintain_reports(session, policy, now, state.server_started_at)
                await schedule_reminders(session, policy, state, now)
                await schedule_summary(session, policy, now, state)
        except DATABASE_ERRORS:
            logger.exception("Could not schedule Pocket alerts")
        await asyncio.sleep(poll_seconds)


async def deliver_alerts(
    sessions: async_sessionmaker[AsyncSession],
    policy: AlertSettings,
    transport: AlertTransport,
    channel: Channel,
    clock: Clock,
    poll_seconds: float,
) -> None:
    while True:
        try:
            async with asyncio.timeout(12), sessions.begin() as session:
                now = clock()
                delivery = await claim(session, channel, now, quiet=policy.quiet_release(now) > now)
                if delivery is not None:
                    # Keep the row locked until the send attempt is committed. An interrupted
                    # transaction leaves it eligible for delivery after restart.
                    error = await transport.send(
                        delivery.channel,
                        delivery.event_id,
                        subject=delivery.subject,
                        message=delivery.message,
                    )
                    save_attempt(session, delivery, clock(), error)
            if delivery is not None:
                continue
        except DATABASE_ERRORS:
            logger.exception("Could not process Pocket %s deliveries", channel)
        await asyncio.sleep(poll_seconds)
