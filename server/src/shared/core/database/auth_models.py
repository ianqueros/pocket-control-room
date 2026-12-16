from datetime import datetime
from typing import Literal
from uuid import UUID

from sqlalchemy import BigInteger, CheckConstraint, DateTime, ForeignKey, String
from sqlalchemy.orm import Mapped, mapped_column

from shared.core.database.models import TableBase

Zone = Literal["public", "private"]
Ceremony = Literal["register", "login"]


class AuthAccount(TableBase):
    __tablename__ = "pocket_auth_account"
    __table_args__ = (CheckConstraint("id", name="pocket_auth_account_singleton"),)

    id: Mapped[bool] = mapped_column(primary_key=True)
    user_handle: Mapped[UUID]
    password_hash: Mapped[str | None]


class AuthCredential(TableBase):
    __tablename__ = "pocket_auth_credentials"

    id: Mapped[bytes] = mapped_column(primary_key=True)
    public_key: Mapped[bytes]
    sign_count: Mapped[int] = mapped_column(BigInteger)


class AuthChallenge(TableBase):
    __tablename__ = "pocket_auth_challenges"

    digest: Mapped[bytes] = mapped_column(primary_key=True)
    zone: Mapped[Zone] = mapped_column(String(7))
    ceremony: Mapped[Ceremony] = mapped_column(String(8))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)


class AuthSession(TableBase):
    __tablename__ = "pocket_auth_sessions"

    id: Mapped[UUID] = mapped_column(primary_key=True)
    zone: Mapped[Zone] = mapped_column(String(7))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    access_digest: Mapped[bytes] = mapped_column(unique=True)
    access_expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class AuthRefresh(TableBase):
    __tablename__ = "pocket_auth_refresh"

    digest: Mapped[bytes] = mapped_column(primary_key=True)
    session_id: Mapped[UUID] = mapped_column(
        ForeignKey("pocket_auth_sessions.id", ondelete="CASCADE"), index=True
    )
    used: Mapped[bool]
