"""Persist collector baselines, stale observations and per-run incidents."""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "0004"
down_revision = "0003"
branch_labels = None
depends_on = None


def change_statuses(*, allow_stale: bool) -> None:
    values = "'ok', 'warn', 'fail', 'stale'" if allow_stale else "'ok', 'warn', 'fail'"
    for table, column, constraint in (
        ("pocket_checks", "last_status", "pocket_checks_last_status"),
        ("pocket_check_results", "status", "pocket_results_status"),
        ("pocket_check_results", "probe_status", "pocket_results_probe_status"),
    ):
        op.drop_constraint(constraint, table, type_="check")
        if not allow_stale:
            op.execute(f"UPDATE {table} SET {column} = 'fail' WHERE {column} = 'stale'")
        op.alter_column(table, column, type_=sa.String(5 if allow_stale else 4))
        op.create_check_constraint(constraint, table, f"{column} IN ({values})")


def open_index(*, keyed: bool) -> None:
    op.drop_index("pocket_incidents_one_open", table_name="pocket_incidents")
    predicate = "closed_at IS NULL AND event_key IS NULL" if keyed else "closed_at IS NULL"
    op.create_index(
        "pocket_incidents_one_open",
        "pocket_incidents",
        ["check_id"],
        unique=True,
        postgresql_where=sa.text(predicate),
    )


def upgrade() -> None:
    change_statuses(allow_stale=True)
    op.add_column("pocket_checks", sa.Column("baseline", postgresql.JSONB()))
    op.add_column("pocket_incidents", sa.Column("event_key", sa.String(36)))
    open_index(keyed=True)
    op.create_index(
        "pocket_incidents_event_key", "pocket_incidents", ["check_id", "event_key"], unique=True
    )


def downgrade() -> None:
    # Older Pocket cannot display multiple open incidents for a check.
    op.execute(
        "UPDATE pocket_incidents SET closed_at = GREATEST(opened_at, now()) "
        "WHERE event_key IS NOT NULL AND closed_at IS NULL"
    )
    open_index(keyed=False)
    op.drop_index("pocket_incidents_event_key", table_name="pocket_incidents")
    op.drop_column("pocket_incidents", "event_key")
    op.drop_column("pocket_checks", "baseline")
    change_statuses(allow_stale=False)
