"""Installation: the singleton runtime record and monitor downtime."""

import sqlalchemy as sa

from alembic import op

revision = "0001"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    timestamp = sa.DateTime(timezone=True)
    installation = op.create_table(
        "pocket_installation",
        sa.Column("id", sa.Boolean(), primary_key=True),
        sa.Column("installed_at", timestamp, nullable=False, server_default=sa.func.now()),
        sa.Column("server_started_at", timestamp),
        sa.Column("server_seen_at", timestamp),
        sa.Column("worker_received_at", timestamp),
        sa.Column("stale_grace_at", timestamp),
        sa.Column("summary_day", sa.Date()),
        sa.Column("alert_window_at", timestamp),
        sa.Column("next_reminder_at", timestamp),
        sa.CheckConstraint("id", name="pocket_installation_singleton"),
    )
    op.bulk_insert(installation, [{"id": True}])
    # Periods when the monitor itself was down, reported in the next daily summary.
    op.create_table(
        "pocket_downtimes",
        sa.Column("started_at", timestamp, primary_key=True),
        sa.Column("ended_at", timestamp, nullable=False),
    )


def downgrade() -> None:
    op.drop_table("pocket_downtimes")
    op.drop_table("pocket_installation")
