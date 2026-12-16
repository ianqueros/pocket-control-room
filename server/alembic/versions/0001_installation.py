"""Record the installation initialized by Alembic."""

import sqlalchemy as sa

from alembic import op

revision = "0001"
down_revision = None
branch_labels = None
depends_on = None


def upgrade() -> None:
    installation = op.create_table(
        "pocket_installation",
        sa.Column("id", sa.Boolean(), primary_key=True),
        sa.Column(
            "installed_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()
        ),
        sa.CheckConstraint("id", name="pocket_installation_singleton"),
    )
    op.bulk_insert(installation, [{"id": True}])


def downgrade() -> None:
    op.drop_table("pocket_installation")
