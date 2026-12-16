"""Persist pending and flapping state."""

import sqlalchemy as sa

from alembic import op

revision = "0010"
down_revision = "0009"
branch_labels = None
depends_on = None


TIMERS = ("failure_since", "recovery_since", "flap_changed_at")


def upgrade() -> None:
    for column in TIMERS:
        op.add_column("pocket_checks", sa.Column(column, sa.DateTime(timezone=True)))
    op.add_column("pocket_checks", sa.Column("flap_status", sa.String(13)))
    op.alter_column("pocket_alert_changes", "status", type_=sa.String(13))
    op.execute(
        "DELETE FROM pocket_alert_changes c USING pocket_incidents i "
        "WHERE c.incident_id = i.id AND c.delivery_event_id IS NULL AND i.severity = 'low'"
    )
    op.execute(
        "UPDATE pocket_deliveries d SET canceled_at = now() FROM pocket_incidents i "
        "WHERE d.incident_id = i.id AND d.sent_at IS NULL AND d.canceled_at IS NULL "
        "AND i.severity = 'low'"
    )


def downgrade() -> None:
    op.execute("DELETE FROM pocket_alert_changes WHERE kind IN ('flapping', 'stable')")
    op.alter_column("pocket_alert_changes", "status", type_=sa.String(5))
    op.drop_column("pocket_checks", "flap_status")
    for column in reversed(TIMERS):
        op.drop_column("pocket_checks", column)
