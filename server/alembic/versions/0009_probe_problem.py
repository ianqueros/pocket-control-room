"""Record probe network problems separately from target failures."""

import sqlalchemy as sa

from alembic import op

revision = "0009"
down_revision = "0008"
branch_labels = None
depends_on = None

STATUS_COLUMNS = (
    ("pocket_checks", "last_status", "pocket_checks_last_status"),
    ("pocket_check_results", "status", "pocket_results_status"),
)


def upgrade() -> None:
    for table, column, constraint in STATUS_COLUMNS:
        op.drop_constraint(constraint, table, type_="check")
        op.alter_column(table, column, type_=sa.String(13))
        op.create_check_constraint(
            constraint, table, f"{column} IN ('ok', 'warn', 'fail', 'stale', 'probe-problem')"
        )


def downgrade() -> None:
    for table, column, constraint in STATUS_COLUMNS:
        op.execute(f"UPDATE {table} SET {column} = 'warn' WHERE {column} = 'probe-problem'")
        op.drop_constraint(constraint, table, type_="check")
        op.alter_column(table, column, type_=sa.String(5))
        op.create_check_constraint(
            constraint, table, f"{column} IN ('ok', 'warn', 'fail', 'stale')"
        )
