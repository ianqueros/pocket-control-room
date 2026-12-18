FROM python:3.13-slim-bookworm AS base

FROM base AS dependencies
COPY --from=ghcr.io/astral-sh/uv:0.11.3 /uv /usr/local/bin/uv
WORKDIR /app
ENV UV_LINK_MODE=copy UV_COMPILE_BYTECODE=1
COPY pyproject.toml uv.lock ./
RUN uv sync --locked --no-dev

FROM base
WORKDIR /app
ENV PATH="/app/.venv/bin:$PATH" \
    PYTHONPATH=/app/src \
    PYTHONUNBUFFERED=1 \
    PYTHONDONTWRITEBYTECODE=1
COPY --from=dependencies /app/.venv .venv
COPY alembic.ini ./
COPY alembic/ alembic/
COPY src/ src/
COPY --chmod=0755 pocket /usr/local/bin/pocket
USER 10001:10001
EXPOSE 8080
CMD ["sh", "-ec", "alembic upgrade head; exec uvicorn pocket.api.main:create_app --factory --host 0.0.0.0 --port 8080 --no-proxy-headers --no-access-log --ws none"]
