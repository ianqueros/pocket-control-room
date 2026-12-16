"""Keep the latest deployed files sample for manifest updates and outages."""

import sqlalchemy as sa
from sqlalchemy.dialects import postgresql

from alembic import op

revision = "0008"
down_revision = "0007"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("pocket_checks", sa.Column("drift_sample", postgresql.JSONB()))
    op.add_column("pocket_checks", sa.Column("drift_sample_at", sa.DateTime(timezone=True)))


def downgrade() -> None:
    op.drop_column("pocket_checks", "drift_sample_at")
    op.drop_column("pocket_checks", "drift_sample")
