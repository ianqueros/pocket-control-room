"""Alerts: incidents, grouped alert changes, notification deliveries and their failures."""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "0003"
down_revision = "0002"
branch_labels = None
depends_on = None


def upgrade() -> None:
    timestamp = sa.DateTime(timezone=True)
    op.create_table(
        "pocket_incidents",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("check_id", sa.String(128), sa.ForeignKey("pocket_checks.id"), nullable=False),
        sa.Column("check_name", sa.String(128), nullable=False),
        sa.Column("severity", sa.String(6), nullable=False),
        # Collector rules open one incident per event; probes have no key.
        sa.Column("event_key", sa.String(36)),
        sa.Column("opened_at", timestamp, nullable=False),
        sa.Column("closed_at", timestamp),
        sa.Column("first_problem", postgresql.JSONB(), nullable=False),
        sa.Column("last_problem", postgresql.JSONB(), nullable=False),
        sa.Column("quiet_until", timestamp),
        sa.Column("quiet_suppressed", sa.Boolean(), nullable=False, server_default=sa.false()),
        sa.CheckConstraint("closed_at >= opened_at", name="pocket_incidents_time_order"),
        sa.CheckConstraint(
            "severity IN ('low', 'medium', 'high')", name="pocket_incidents_severity"
        ),
    )
    op.create_index(
        "pocket_incidents_one_open",
        "pocket_incidents",
        ["check_id"],
        unique=True,
        postgresql_where=sa.text("closed_at IS NULL AND event_key IS NULL"),
    )
    op.create_index(
        "pocket_incidents_event_key", "pocket_incidents", ["check_id", "event_key"], unique=True
    )
    op.create_index("pocket_incidents_history", "pocket_incidents", ["check_id", "opened_at"])
    op.create_index("pocket_incidents_closed_at", "pocket_incidents", ["closed_at"])

    op.create_table(
        "pocket_alert_changes",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column(
            "incident_id", sa.Integer(), sa.ForeignKey("pocket_incidents.id"), nullable=False
        ),
        sa.Column("kind", sa.String(8), nullable=False),
        sa.Column("status", sa.String(13), nullable=False),
        sa.Column("summary", sa.Text(), nullable=False),
        sa.Column("due_at", timestamp, nullable=False),
        sa.Column("delivery_event_id", sa.Uuid()),
    )
    op.create_index(
        "pocket_alert_changes_due",
        "pocket_alert_changes",
        ["due_at"],
        postgresql_where=sa.text("delivery_event_id IS NULL"),
    )
    op.create_index(
        "pocket_alert_changes_incident",
        "pocket_alert_changes",
        ["incident_id", "delivery_event_id"],
    )
    op.create_index(
        "pocket_alert_changes_group", "pocket_alert_changes", ["delivery_event_id", "incident_id"]
    )

    op.create_table(
        "pocket_deliveries",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("event_id", sa.Uuid(), nullable=False),
        sa.Column("incident_id", sa.Integer(), sa.ForeignKey("pocket_incidents.id")),
        sa.Column("event", sa.String(8), nullable=False),
        sa.Column("channel", sa.String(8), nullable=False),
        sa.Column("subject", sa.String(160), nullable=False),
        sa.Column("message", sa.Text(), nullable=False),
        sa.Column("available_at", timestamp, nullable=False),
        sa.Column("defer_in_quiet", sa.Boolean(), nullable=False),
        sa.Column("sent_at", timestamp),
        sa.Column("canceled_at", timestamp),
        sa.Column("attempts", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("last_error", sa.String(128)),
    )
    op.create_index(
        "pocket_deliveries_event", "pocket_deliveries", ["event_id", "channel"], unique=True
    )
    op.create_index(
        "pocket_deliveries_incident", "pocket_deliveries", ["incident_id", "channel", "id"]
    )
    op.create_index(
        "pocket_deliveries_pending",
        "pocket_deliveries",
        ["channel", "available_at", "id"],
        postgresql_where=sa.text("sent_at IS NULL AND canceled_at IS NULL"),
    )
    op.create_index(
        "pocket_deliveries_sent",
        "pocket_deliveries",
        ["channel", "sent_at"],
        postgresql_where=sa.text("sent_at IS NOT NULL"),
    )
    op.create_table(
        "pocket_delivery_failures",
        sa.Column(
            "delivery_id", sa.Integer(), sa.ForeignKey("pocket_deliveries.id"), primary_key=True
        ),
        sa.Column("attempt", sa.Integer(), primary_key=True),
        sa.Column("channel", sa.String(8), nullable=False),
        sa.Column("failed_at", timestamp, nullable=False),
        sa.Column("error", sa.String(128), nullable=False),
    )
    op.create_index(
        "pocket_delivery_failures_latest",
        "pocket_delivery_failures",
        ["channel", "failed_at", "delivery_id", "attempt"],
    )


def downgrade() -> None:
    op.drop_table("pocket_delivery_failures")
    op.drop_table("pocket_deliveries")
    op.drop_table("pocket_alert_changes")
    op.drop_table("pocket_incidents")
