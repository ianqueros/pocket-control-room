"""Add passkeys, fallback password and zone-bound sessions."""

import sqlalchemy as sa

from alembic import op

revision = "0011"
down_revision = "0010"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "pocket_auth_account",
        sa.Column("id", sa.Boolean(), primary_key=True),
        sa.Column("user_handle", sa.Uuid(), nullable=False),
        sa.Column("password_hash", sa.String()),
        sa.CheckConstraint("id", name="pocket_auth_account_singleton"),
    )
    op.execute("INSERT INTO pocket_auth_account (id, user_handle) VALUES (true, gen_random_uuid())")
    op.create_table(
        "pocket_auth_credentials",
        sa.Column("id", sa.LargeBinary(), primary_key=True),
        sa.Column("public_key", sa.LargeBinary(), nullable=False),
        sa.Column("sign_count", sa.BigInteger(), nullable=False),
    )
    op.create_table(
        "pocket_auth_challenges",
        sa.Column("digest", sa.LargeBinary(), primary_key=True),
        sa.Column("zone", sa.String(7), nullable=False),
        sa.Column("ceremony", sa.String(8), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index(
        "ix_pocket_auth_challenges_expires_at", "pocket_auth_challenges", ["expires_at"]
    )
    op.create_table(
        "pocket_auth_sessions",
        sa.Column("id", sa.Uuid(), primary_key=True),
        sa.Column("zone", sa.String(7), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("expires_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("revoked_at", sa.DateTime(timezone=True)),
        sa.Column("access_digest", sa.LargeBinary(), nullable=False, unique=True),
        sa.Column("access_expires_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_index("ix_pocket_auth_sessions_expires_at", "pocket_auth_sessions", ["expires_at"])
    op.create_table(
        "pocket_auth_refresh",
        sa.Column("digest", sa.LargeBinary(), primary_key=True),
        sa.Column(
            "session_id",
            sa.Uuid(),
            sa.ForeignKey("pocket_auth_sessions.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("used", sa.Boolean(), nullable=False),
    )
    op.create_index("ix_pocket_auth_refresh_session_id", "pocket_auth_refresh", ["session_id"])


def downgrade() -> None:
    op.drop_table("pocket_auth_refresh")
    op.drop_table("pocket_auth_sessions")
    op.drop_table("pocket_auth_challenges")
    op.drop_table("pocket_auth_credentials")
    op.drop_table("pocket_auth_account")
