import asyncio

from asyncpg import PostgresError  # type: ignore[import-untyped]
from sqlalchemy import select
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)

from shared.core.config import Settings
from shared.core.database.models import Installation

PROBE_TIMEOUT = 1.0
DATABASE_ERRORS = (PostgresError, SQLAlchemyError, OSError)


def create_engine(settings: Settings) -> AsyncEngine:
    return create_async_engine(
        settings.database_url,
        pool_pre_ping=True,
        hide_parameters=True,
        connect_args={"timeout": PROBE_TIMEOUT},
    )


async def database_ready(sessions: async_sessionmaker[AsyncSession]) -> bool:
    try:
        async with asyncio.timeout(PROBE_TIMEOUT), sessions() as session:
            return await session.scalar(select(Installation.id)) is True
    except DATABASE_ERRORS:
        return False
