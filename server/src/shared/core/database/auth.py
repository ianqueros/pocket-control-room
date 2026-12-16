import re
from dataclasses import dataclass
from datetime import datetime, timedelta
from hashlib import sha256
from secrets import token_bytes, token_urlsafe
from uuid import UUID, uuid4

from sqlalchemy import ColumnElement, delete, func, or_, select, update
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from shared.core.alerts import Clock
from shared.core.database.auth_models import (
    AuthAccount,
    AuthChallenge,
    AuthRefresh,
    AuthSession,
    Ceremony,
    Zone,
)

CHALLENGE_TTL = timedelta(minutes=2)
ACCESS_TTL = timedelta(minutes=15)
SESSION_TTL = timedelta(days=7)
TOKEN = re.compile(r"[A-Za-z0-9_-]{43}")


def token_digest(token: str | None) -> bytes | None:
    if token is None or TOKEN.fullmatch(token) is None:
        return None
    return sha256(token.encode("ascii")).digest()


@dataclass(frozen=True)
class SessionTokens:
    access: str
    refresh: str
    access_age: int
    refresh_age: int


async def set_tokens(
    session: AsyncSession, row: AuthSession, now: datetime, *, new: bool = False
) -> SessionTokens:
    access = token_urlsafe(32)
    refresh = token_urlsafe(32)
    row.access_digest = sha256(access.encode("ascii")).digest()
    row.access_expires_at = min(now + ACCESS_TTL, row.expires_at)
    if new:
        session.add(row)
        await session.flush()
    session.add(
        AuthRefresh(digest=sha256(refresh.encode("ascii")).digest(), session_id=row.id, used=False)
    )
    return SessionTokens(
        access,
        refresh,
        int((row.access_expires_at - now).total_seconds()),
        int((row.expires_at - now).total_seconds()),
    )


async def auth_account(session: AsyncSession) -> AuthAccount:
    account = await session.get(AuthAccount, True)
    assert account is not None  # Created by Alembic.
    return account


async def prune_auth(session: AsyncSession, now: datetime) -> None:
    await session.execute(delete(AuthChallenge).where(AuthChallenge.expires_at <= now))
    await session.execute(delete(AuthSession).where(AuthSession.expires_at <= now))


def active_sessions(now: datetime) -> tuple[ColumnElement[bool], ColumnElement[bool]]:
    return AuthSession.revoked_at.is_(None), AuthSession.expires_at > now


class AuthStore:
    def __init__(self, sessions: async_sessionmaker[AsyncSession], clock: Clock) -> None:
        self.sessions = sessions
        self.clock = clock

    async def authenticated(self, zone: Zone, access: str | None) -> bool:
        digest = token_digest(access)
        if digest is None:
            return False
        now = self.clock()
        async with self.sessions() as session:
            return (
                await session.scalar(
                    select(AuthSession.id).where(
                        AuthSession.access_digest == digest,
                        AuthSession.zone == zone,
                        AuthSession.access_expires_at > now,
                        *active_sessions(now),
                    )
                )
                is not None
            )

    def issue_challenge(self, session: AsyncSession, zone: Zone, ceremony: Ceremony) -> bytes:
        challenge = token_bytes(32)
        session.add(
            AuthChallenge(
                digest=sha256(challenge).digest(),
                zone=zone,
                ceremony=ceremony,
                expires_at=self.clock() + CHALLENGE_TTL,
            )
        )
        return challenge

    async def consume_challenge(self, zone: Zone, ceremony: Ceremony, challenge: bytes) -> bool:
        # Commit first: failed verification must not restore a consumed challenge.
        async with self.sessions.begin() as session:
            return (
                await session.scalar(
                    delete(AuthChallenge)
                    .where(
                        AuthChallenge.digest == sha256(challenge).digest(),
                        AuthChallenge.zone == zone,
                        AuthChallenge.ceremony == ceremony,
                        AuthChallenge.expires_at > self.clock(),
                    )
                    .returning(AuthChallenge.digest)
                )
                is not None
            )

    async def new_session(self, session: AsyncSession, zone: Zone) -> SessionTokens:
        now = self.clock()
        row = AuthSession(id=uuid4(), zone=zone, created_at=now, expires_at=now + SESSION_TTL)
        return await set_tokens(session, row, now, new=True)

    async def refresh(self, zone: Zone, refresh: str | None) -> SessionTokens | None:
        digest = token_digest(refresh)
        if digest is None:
            return None
        async with self.sessions.begin() as session:
            row = await session.scalar(
                select(AuthSession)
                .join(AuthRefresh)
                .where(AuthRefresh.digest == digest, AuthSession.zone == zone)
                .with_for_update(of=AuthSession)
            )
            now = self.clock()
            if row is None or row.revoked_at is not None or row.expires_at <= now:
                return None
            # Read the refresh row after acquiring the session lock. A concurrent rotation may
            # have committed while this request waited for the lock.
            token = await session.get_one(AuthRefresh, digest)
            if token.used:
                row.revoked_at = now
                return None
            token.used = True
            return await set_tokens(session, row, now)

    async def logout(self, zone: Zone, access: str | None, refresh: str | None) -> None:
        matching = []
        if (digest := token_digest(access)) is not None:
            matching.append(AuthSession.access_digest == digest)
        if (digest := token_digest(refresh)) is not None:
            matching.append(
                AuthSession.id.in_(
                    select(AuthRefresh.session_id).where(AuthRefresh.digest == digest)
                )
            )
        if matching:
            now = self.clock()
            async with self.sessions.begin() as session:
                await session.execute(
                    update(AuthSession)
                    .where(AuthSession.zone == zone, or_(*matching), *active_sessions(now))
                    .values(revoked_at=now)
                )

    async def list_sessions(self) -> list[AuthSession]:
        async with self.sessions() as session:
            return list(
                await session.scalars(
                    select(AuthSession)
                    .where(*active_sessions(self.clock()))
                    .order_by(AuthSession.created_at, AuthSession.id)
                )
            )

    async def revoke_sessions(self, session_id: UUID | None) -> int:
        now = self.clock()
        statement = update(AuthSession).where(*active_sessions(now)).values(revoked_at=now)
        if session_id is not None:
            statement = statement.where(AuthSession.id == session_id)
        async with self.sessions.begin() as session:
            revoked = statement.returning(AuthSession.id).cte()
            result = await session.execute(select(func.count()).select_from(revoked))
            return int(result.scalar_one())
