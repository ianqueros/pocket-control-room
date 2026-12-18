from datetime import date, datetime
from typing import cast
from uuid import UUID

from sqlalchemy import (
    BigInteger,
    CheckConstraint,
    ColumnElement,
    DateTime,
    ForeignKey,
    Index,
    String,
    Text,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import DeclarativeBase, Mapped, mapped_column

from pocket.domain.alerts import ChangeKind, Channel, Event
from pocket.domain.auth import Ceremony, Zone
from pocket.domain.checks import (
    CHECK_TYPE_FIELD,
    BaseCheckDefinition,
    CheckStatus,
    Evidence,
    Severity,
    check_types,
)


class Base(DeclarativeBase):
    pass


class Installation(Base):
    __tablename__ = "pocket_installation"
    __table_args__ = (CheckConstraint("id", name="pocket_installation_singleton"),)

    id: Mapped[bool] = mapped_column(primary_key=True)
    installed_at: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now()
    )
    summary_day: Mapped[date | None]
    server_seen_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    # Report grace starts here on server startup or detected host resume.
    server_started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    worker_received_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    stale_grace_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    alert_window_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    next_reminder_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


class Downtime(Base):
    __tablename__ = "pocket_downtimes"

    started_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), primary_key=True)
    ended_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class Check(Base):
    __tablename__ = "pocket_checks"
    __table_args__ = (
        CheckConstraint(
            "last_status IN ('ok', 'warn', 'fail', 'stale', 'probe-problem')",
            name="pocket_checks_last_status",
        ),
        CheckConstraint(
            "(last_run_at IS NULL) = (last_status IS NULL)", name="pocket_checks_last_run"
        ),
        CheckConstraint("consecutive_failures >= 0", name="pocket_checks_failure_count"),
    )

    id: Mapped[str] = mapped_column(String(128), primary_key=True)
    definition: Mapped[Evidence] = mapped_column(JSONB)
    retired_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_run_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    last_status: Mapped[CheckStatus | None] = mapped_column(String(13))
    consecutive_failures: Mapped[int] = mapped_column(server_default="0")
    failure_since: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    recovery_since: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    flap_changed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    flap_status: Mapped[CheckStatus | None] = mapped_column(String(13))
    active_since: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    baseline: Mapped[Evidence | None] = mapped_column(JSONB)
    report_last_success_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    report_last_error: Mapped[str | None] = mapped_column(String(1024))
    report_late_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    drift_sample: Mapped[Evidence | None] = mapped_column(JSONB)
    drift_sample_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))


def check_is(model: type[BaseCheckDefinition]) -> ColumnElement[bool]:
    field = cast(ColumnElement[str], Check.definition[CHECK_TYPE_FIELD].astext)
    return field.in_(check_types(model))


class CheckResult(Base):
    __tablename__ = "pocket_check_results"
    __table_args__ = (
        Index("pocket_results_ran_at", "ran_at"),
        CheckConstraint(
            "status IN ('ok', 'warn', 'fail', 'stale', 'probe-problem')",
            name="pocket_results_status",
        ),
        CheckConstraint(
            "probe_status IN ('ok', 'warn', 'fail', 'stale')", name="pocket_results_probe_status"
        ),
        CheckConstraint("duration_ms >= 0", name="pocket_results_duration"),
        CheckConstraint("started_at <= ran_at", name="pocket_results_time_order"),
    )

    check_id: Mapped[str] = mapped_column(
        String(128), ForeignKey("pocket_checks.id"), primary_key=True
    )
    ran_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), primary_key=True)
    started_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    status: Mapped[CheckStatus] = mapped_column(String(13))
    probe_status: Mapped[CheckStatus] = mapped_column(String(5))
    summary: Mapped[str] = mapped_column(String(1024))
    evidence: Mapped[Evidence] = mapped_column(JSONB)
    duration_ms: Mapped[int]


class Incident(Base):
    __tablename__ = "pocket_incidents"
    __table_args__ = (
        Index(
            "pocket_incidents_one_open",
            "check_id",
            unique=True,
            postgresql_where=text("closed_at IS NULL AND event_key IS NULL"),
        ),
        Index("pocket_incidents_event_key", "check_id", "event_key", unique=True),
        Index("pocket_incidents_history", "check_id", "opened_at"),
        Index("pocket_incidents_closed_at", "closed_at"),
        CheckConstraint("closed_at >= opened_at", name="pocket_incidents_time_order"),
        CheckConstraint("severity IN ('low', 'medium', 'high')", name="pocket_incidents_severity"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    check_id: Mapped[str] = mapped_column(String(128), ForeignKey("pocket_checks.id"))
    check_name: Mapped[str] = mapped_column(String(128))
    event_key: Mapped[str | None] = mapped_column(String(36))
    severity: Mapped[Severity] = mapped_column(String(6))
    opened_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    closed_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    first_problem: Mapped[Evidence] = mapped_column(JSONB)
    last_problem: Mapped[Evidence] = mapped_column(JSONB)
    quiet_until: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    quiet_suppressed: Mapped[bool] = mapped_column(server_default=text("false"))


class AlertChange(Base):
    __tablename__ = "pocket_alert_changes"
    __table_args__ = (
        Index(
            "pocket_alert_changes_due",
            "due_at",
            postgresql_where=text("delivery_event_id IS NULL"),
        ),
        Index("pocket_alert_changes_incident", "incident_id", "delivery_event_id"),
        Index("pocket_alert_changes_group", "delivery_event_id", "incident_id"),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    incident_id: Mapped[int] = mapped_column(ForeignKey("pocket_incidents.id"))
    kind: Mapped[ChangeKind] = mapped_column(String(8))
    status: Mapped[CheckStatus] = mapped_column(String(13))
    summary: Mapped[str] = mapped_column(Text)
    due_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    delivery_event_id: Mapped[UUID | None]


class Delivery(Base):
    __tablename__ = "pocket_deliveries"
    __table_args__ = (
        Index("pocket_deliveries_event", "event_id", "channel", unique=True),
        Index("pocket_deliveries_incident", "incident_id", "channel", "id"),
        Index(
            "pocket_deliveries_pending",
            "channel",
            "available_at",
            "id",
            postgresql_where=text("sent_at IS NULL AND canceled_at IS NULL"),
        ),
        Index(
            "pocket_deliveries_sent",
            "channel",
            "sent_at",
            postgresql_where=text("sent_at IS NOT NULL"),
        ),
    )

    id: Mapped[int] = mapped_column(primary_key=True)
    event_id: Mapped[UUID]
    incident_id: Mapped[int | None] = mapped_column(ForeignKey("pocket_incidents.id"))
    event: Mapped[Event] = mapped_column(String(8))
    channel: Mapped[Channel] = mapped_column(String(8))
    subject: Mapped[str] = mapped_column(String(160))
    message: Mapped[str] = mapped_column(Text)
    available_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    defer_in_quiet: Mapped[bool]
    sent_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    canceled_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    attempts: Mapped[int] = mapped_column(server_default="0")
    last_error: Mapped[str | None] = mapped_column(String(128))


class DeliveryFailure(Base):
    __tablename__ = "pocket_delivery_failures"
    __table_args__ = (
        Index("pocket_delivery_failures_latest", "channel", "failed_at", "delivery_id", "attempt"),
    )

    delivery_id: Mapped[int] = mapped_column(ForeignKey("pocket_deliveries.id"), primary_key=True)
    attempt: Mapped[int] = mapped_column(primary_key=True)
    channel: Mapped[Channel] = mapped_column(String(8))
    failed_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    error: Mapped[str] = mapped_column(String(128))


class AuthAccount(Base):
    __tablename__ = "pocket_auth_account"
    __table_args__ = (CheckConstraint("id", name="pocket_auth_account_singleton"),)

    id: Mapped[bool] = mapped_column(primary_key=True)
    user_handle: Mapped[UUID]
    password_hash: Mapped[str | None]


class AuthCredential(Base):
    __tablename__ = "pocket_auth_credentials"

    id: Mapped[bytes] = mapped_column(primary_key=True)
    public_key: Mapped[bytes]
    sign_count: Mapped[int] = mapped_column(BigInteger)


class AuthChallenge(Base):
    __tablename__ = "pocket_auth_challenges"

    digest: Mapped[bytes] = mapped_column(primary_key=True)
    zone: Mapped[Zone] = mapped_column(String(7))
    ceremony: Mapped[Ceremony] = mapped_column(String(8))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)


class AuthSession(Base):
    __tablename__ = "pocket_auth_sessions"

    id: Mapped[UUID] = mapped_column(primary_key=True)
    zone: Mapped[Zone] = mapped_column(String(7))
    created_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    revoked_at: Mapped[datetime | None] = mapped_column(DateTime(timezone=True))
    access_digest: Mapped[bytes] = mapped_column(unique=True)
    access_expires_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class AuthRefresh(Base):
    __tablename__ = "pocket_auth_refresh"

    digest: Mapped[bytes] = mapped_column(primary_key=True)
    session_id: Mapped[UUID] = mapped_column(
        ForeignKey("pocket_auth_sessions.id", ondelete="CASCADE"), index=True
    )
    used: Mapped[bool]
