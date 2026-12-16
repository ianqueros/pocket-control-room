"""Persist job report times and report-only check state."""

import sqlalchemy as sa

from alembic import op

revision = "0007"
down_revision = "0006"
branch_labels = None
depends_on = None


def upgrade() -> None:
    timestamp = sa.DateTime(timezone=True)
    op.add_column("pocket_installation", sa.Column("server_started_at", timestamp))
    op.add_column("pocket_checks", sa.Column("report_last_success_at", timestamp))
    op.add_column("pocket_checks", sa.Column("report_last_error", sa.String(1024)))
    op.add_column("pocket_checks", sa.Column("report_late_at", timestamp))
    op.add_column("pocket_check_results", sa.Column("started_at", timestamp))
    op.create_check_constraint(
        "pocket_results_time_order", "pocket_check_results", "started_at <= ran_at"
    )


def downgrade() -> None:
    op.drop_constraint("pocket_results_time_order", "pocket_check_results", type_="check")
    op.drop_column("pocket_check_results", "started_at")
    op.drop_column("pocket_checks", "report_late_at")
    op.drop_column("pocket_checks", "report_last_error")
    op.drop_column("pocket_checks", "report_last_success_at")
    op.drop_column("pocket_installation", "server_started_at")
