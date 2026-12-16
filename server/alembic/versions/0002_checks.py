"""Persist the check catalog and run history."""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "0002"
down_revision = "0001"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "pocket_checks",
        sa.Column("id", sa.String(128), primary_key=True),
        sa.Column("definition", postgresql.JSONB(), nullable=False),
        sa.Column("retired_at", sa.DateTime(timezone=True)),
        sa.Column("last_run_at", sa.DateTime(timezone=True)),
        sa.Column("last_status", sa.String(4)),
        sa.Column("consecutive_failures", sa.Integer(), nullable=False, server_default="0"),
        sa.CheckConstraint(
            "last_status IN ('ok', 'warn', 'fail')", name="pocket_checks_last_status"
        ),
        sa.CheckConstraint(
            "(last_run_at IS NULL) = (last_status IS NULL)", name="pocket_checks_last_run"
        ),
        sa.CheckConstraint("consecutive_failures >= 0", name="pocket_checks_failure_count"),
    )
    op.create_table(
        "pocket_check_results",
        sa.Column("check_id", sa.String(128), sa.ForeignKey("pocket_checks.id"), primary_key=True),
        sa.Column("ran_at", sa.DateTime(timezone=True), primary_key=True),
        sa.Column("status", sa.String(4), nullable=False),
        sa.Column("probe_status", sa.String(4), nullable=False),
        sa.Column("summary", sa.String(1024), nullable=False),
        sa.Column("evidence", postgresql.JSONB(), nullable=False),
        sa.Column("duration_ms", sa.Integer(), nullable=False),
        sa.CheckConstraint("status IN ('ok', 'warn', 'fail')", name="pocket_results_status"),
        sa.CheckConstraint(
            "probe_status IN ('ok', 'warn', 'fail')", name="pocket_results_probe_status"
        ),
        sa.CheckConstraint("duration_ms >= 0", name="pocket_results_duration"),
    )
    op.create_index("pocket_results_ran_at", "pocket_check_results", ["ran_at"])


def downgrade() -> None:
    op.drop_table("pocket_check_results")
    op.drop_table("pocket_checks")
