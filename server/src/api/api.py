import asyncio
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from typing import Literal

import httpx
from fastapi import FastAPI, Response, status
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import async_sessionmaker

from api.alerts import alerts_router
from api.auth import auth_router
from api.checks import checks_router
from api.core.auth import AccessControl, load_report_token_hashes
from shared.core.alert_loop import deliver_alerts, maintain_alerts
from shared.core.alerts import CHANNELS, AlertSettings, Clock
from shared.core.checks import load_definitions, now_utc
from shared.core.config import Settings
from shared.core.database.auth import AuthStore, prune_auth
from shared.core.database.checks import (
    MonitorClock,
    add_worker_check,
    maintain_retention,
    monitor_state,
    prune_results,
    start_monitor,
    suspended_seconds,
    sync_catalog,
)
from shared.core.database.drift import ManifestFeed
from shared.core.database.session import create_engine, database_ready
from shared.core.database.summary import schedule_summary
from shared.core.delivery import AlertTransport


class HealthResponse(BaseModel):
    server: Literal["available"] = "available"
    database: Literal["available", "unavailable"]


def create_app(
    *,
    clock: Clock = now_utc,
    poll_seconds: float = 1,
    suspension_time: Callable[[], float] = suspended_seconds,
) -> AccessControl:
    settings = Settings()
    policy = AlertSettings.load(settings.alerts_file)
    report_token_hashes = load_report_token_hashes(settings.report_token_hashes_file)
    engine = create_engine(settings)
    sessions = async_sessionmaker(engine, expire_on_commit=False, autoflush=False)
    auth_store = AuthStore(sessions, clock)
    manifest = ManifestFeed()
    monitor_clock = MonitorClock(clock, suspension_time)

    @asynccontextmanager
    async def lifespan(_: FastAPI) -> AsyncIterator[None]:
        try:
            definitions = load_definitions(settings.checks_file)
            add_worker_check(definitions)
            async with httpx.AsyncClient(trust_env=False) as client:
                transport = AlertTransport(settings, policy, client)
                async with sessions.begin() as session:
                    now = monitor_clock()
                    state = await monitor_state(session, lock=True)
                    await start_monitor(session, state, now)
                    await sync_catalog(session, definitions, now)
                    await prune_results(session, now)
                    await prune_auth(session, now)
                    await session.flush()
                    await schedule_summary(session, policy, now, state)
                async with asyncio.TaskGroup() as group:
                    tasks = [
                        group.create_task(maintain_retention(sessions, clock)),
                        group.create_task(
                            maintain_alerts(sessions, policy, monitor_clock, poll_seconds)
                        ),
                    ]
                    if settings.drift_manifest_url and any(item.drift_host for item in definitions):
                        tasks.append(
                            group.create_task(
                                manifest.run(client, sessions, settings, policy, clock)
                            )
                        )
                    tasks.extend(
                        group.create_task(
                            deliver_alerts(
                                sessions, policy, transport, channel, clock, poll_seconds
                            )
                        )
                        for channel in CHANNELS
                    )
                    try:
                        yield
                    finally:
                        for task in tasks:
                            task.cancel()
                async with sessions.begin() as session:
                    state = await monitor_state(session, lock=True)
                    state.server_seen_at = clock()
        finally:
            await engine.dispose()

    app = FastAPI(
        lifespan=lifespan,
        docs_url=None,
        redoc_url=None,
        openapi_url=None,
        redirect_slashes=False,
    )
    app.include_router(
        checks_router(sessions, policy, monitor_clock, report_token_hashes, manifest)
    )
    app.include_router(alerts_router(sessions, policy, clock))
    app.include_router(auth_router(auth_store, settings))

    @app.get("/api/health")
    async def health(response: Response) -> HealthResponse:
        if await database_ready(sessions):
            return HealthResponse(database="available")
        response.status_code = status.HTTP_503_SERVICE_UNAVAILABLE
        return HealthResponse(database="unavailable")

    return AccessControl(app, settings, auth_store)
