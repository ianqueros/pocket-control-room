"""Checks: the catalog, per-check state (probe, collector, report, drift, alert timers) and
run history."""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "0002"
down_revision = "0001"
branch_labels = None
depends_on = None

STATUSES = "'ok', 'warn', 'fail', 'stale', 'probe-problem'"


def upgrade() -> None:
    timestamp = sa.DateTime(timezone=True)
    op.create_table(
        "pocket_checks",
        sa.Column("id", sa.String(128), primary_key=True),
        sa.Column("definition", postgresql.JSONB(), nullable=False),
        sa.Column("active_since", timestamp, nullable=False),
        sa.Column("retired_at", timestamp),
        sa.Column("last_run_at", timestamp),
        sa.Column("last_status", sa.String(13)),
        sa.Column("consecutive_failures", sa.Integer(), nullable=False, server_default="0"),
        # Collector checks: the accepted baseline.
        sa.Column("baseline", postgresql.JSONB()),
        # Report checks: pushed by backup jobs.
        sa.Column("report_last_success_at", timestamp),
        sa.Column("report_last_error", sa.String(1024)),
        sa.Column("report_late_at", timestamp),
        # Drift checks: the latest deployed-files sample.
        sa.Column("drift_sample", postgresql.JSONB()),
        sa.Column("drift_sample_at", timestamp),
        # Alert policy: pending failure or recovery, and flapping.
        sa.Column("failure_since", timestamp),
        sa.Column("recovery_since", timestamp),
        sa.Column("flap_changed_at", timestamp),
        sa.Column("flap_status", sa.String(13)),
        sa.CheckConstraint(f"last_status IN ({STATUSES})", name="pocket_checks_last_status"),
        sa.CheckConstraint(
            "(last_run_at IS NULL) = (last_status IS NULL)", name="pocket_checks_last_run"
        ),
        sa.CheckConstraint("consecutive_failures >= 0", name="pocket_checks_failure_count"),
    )
    op.create_table(
        "pocket_check_results",
        sa.Column("check_id", sa.String(128), sa.ForeignKey("pocket_checks.id"), primary_key=True),
        sa.Column("ran_at", timestamp, primary_key=True),
        sa.Column("started_at", timestamp),
        sa.Column("status", sa.String(13), nullable=False),
        # The probe's own verdict before the probe-network canary is applied.
        sa.Column("probe_status", sa.String(5), nullable=False),
        sa.Column("summary", sa.String(1024), nullable=False),
        sa.Column("evidence", postgresql.JSONB(), nullable=False),
        sa.Column("duration_ms", sa.Integer(), nullable=False),
        sa.CheckConstraint(f"status IN ({STATUSES})", name="pocket_results_status"),
        sa.CheckConstraint(
            "probe_status IN ('ok', 'warn', 'fail', 'stale')", name="pocket_results_probe_status"
        ),
        sa.CheckConstraint("duration_ms >= 0", name="pocket_results_duration"),
        sa.CheckConstraint("started_at <= ran_at", name="pocket_results_time_order"),
    )
    op.create_index("pocket_results_ran_at", "pocket_check_results", ["ran_at"])


def downgrade() -> None:
    op.drop_table("pocket_check_results")
    op.drop_table("pocket_checks")
