"""Persist monitor progress and downtime for the next summary."""

import sqlalchemy as sa

from alembic import op

revision = "0005"
down_revision = "0004"
branch_labels = None
depends_on = None


def upgrade() -> None:
    for name in ("server_seen_at", "worker_received_at", "stale_grace_at"):
        op.add_column("pocket_installation", sa.Column(name, sa.DateTime(timezone=True)))
    op.create_table(
        "pocket_downtimes",
        sa.Column("started_at", sa.DateTime(timezone=True), primary_key=True),
        sa.Column("ended_at", sa.DateTime(timezone=True), nullable=False),
    )


def downgrade() -> None:
    op.execute(
        "DELETE FROM pocket_delivery_failures WHERE delivery_id IN ("
        "SELECT id FROM pocket_deliveries WHERE incident_id IN ("
        "SELECT id FROM pocket_incidents WHERE check_id = 'pocket-worker'))"
    )
    op.execute(
        "DELETE FROM pocket_deliveries WHERE incident_id IN ("
        "SELECT id FROM pocket_incidents WHERE check_id = 'pocket-worker')"
    )
    for table in ("pocket_incidents", "pocket_check_results", "pocket_checks"):
        column = "id" if table == "pocket_checks" else "check_id"
        op.execute(f"DELETE FROM {table} WHERE {column} = 'pocket-worker'")
    op.drop_table("pocket_downtimes")
    for name in ("stale_grace_at", "worker_received_at", "server_seen_at"):
        op.drop_column("pocket_installation", name)
