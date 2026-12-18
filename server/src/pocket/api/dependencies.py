from dataclasses import dataclass
from typing import Annotated, cast

from fastapi import Depends, Request
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from pocket.config import Settings
from pocket.domain.alerts import AlertSettings, Clock
from pocket.store.auth import AuthStore
from pocket.store.checks import MonitorClock
from pocket.store.drift import ManifestFeed


@dataclass(frozen=True)
class AppResources:
    settings: Settings
    sessions: async_sessionmaker[AsyncSession]
    policy: AlertSettings
    clock: Clock
    monitor_clock: MonitorClock
    auth_store: AuthStore
    report_token_hashes: dict[str, bytes]
    manifest: ManifestFeed


async def app_resources(request: Request) -> AppResources:
    return cast(AppResources, request.app.state.pocket)


Resources = Annotated[AppResources, Depends(app_resources)]
