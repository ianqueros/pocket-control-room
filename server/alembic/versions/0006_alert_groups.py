"""Persist notification windows and group membership."""

import sqlalchemy as sa

from alembic import op

revision = "0006"
down_revision = "0005"
branch_labels = None
depends_on = None


def upgrade() -> None:
    timestamp = sa.DateTime(timezone=True)
    op.add_column("pocket_installation", sa.Column("alert_window_at", timestamp))
    op.add_column("pocket_installation", sa.Column("next_reminder_at", timestamp))
    op.execute(
        "UPDATE pocket_installation SET next_reminder_at = "
        "(SELECT min(next_reminder_at) FROM pocket_incidents WHERE closed_at IS NULL)"
    )
    op.drop_column("pocket_incidents", "next_reminder_at")
    op.create_table(
        "pocket_alert_changes",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column(
            "incident_id", sa.Integer(), sa.ForeignKey("pocket_incidents.id"), nullable=False
        ),
        sa.Column("kind", sa.String(8), nullable=False),
        sa.Column("status", sa.String(5), nullable=False),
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


def downgrade() -> None:
    op.add_column("pocket_incidents", sa.Column("next_reminder_at", sa.DateTime(timezone=True)))
    op.execute("UPDATE pocket_incidents SET next_reminder_at = opened_at + interval '24 hours'")
    op.alter_column("pocket_incidents", "next_reminder_at", nullable=False)
    op.drop_table("pocket_alert_changes")
    op.drop_column("pocket_installation", "next_reminder_at")
    op.drop_column("pocket_installation", "alert_window_at")
