import asyncio
import socket
import ssl
from collections import deque
from collections.abc import AsyncIterator, Callable, Iterator
from contextlib import AbstractAsyncContextManager, asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path
from secrets import token_hex, token_urlsafe
from uuid import uuid4

import httpx
import pytest
import uvicorn
from alembic.config import Config
from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse
from pydantic import JsonValue
from sqlalchemy import insert
from starlette.types import ASGIApp
from testcontainers.community.postgres import PostgresContainer

from alembic import command
from pocket.api.main import create_app
from pocket.config import Settings
from pocket.domain.alerts import Channel, Clock
from pocket.domain.checks import now_utc
from pocket.store.checks import suspended_seconds
from pocket.store.models import AuthAccount, Base, Installation
from pocket.store.session import create_engine


@pytest.fixture(scope="session")
def postgres() -> Iterator[PostgresContainer]:
    with PostgresContainer(
        "postgres:17.12-bookworm",
        username="pocket_test",
        password=f"{token_urlsafe(24)}%@:/",
        dbname="pocket_test",
        driver="asyncpg",
    ) as postgres:
        yield postgres


@pytest.fixture
def owner_login(monkeypatch: pytest.MonkeyPatch) -> str:
    login = "pocket-owner@example.test"
    monkeypatch.setenv("POCKET_OWNER_LOGIN", login)
    return login


@pytest.fixture
def worker_token(monkeypatch: pytest.MonkeyPatch) -> str:
    token = token_urlsafe(24)
    monkeypatch.setenv("POCKET_WORKER_TOKEN", token)
    return token


@pytest.fixture
def gateway_proof_file(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    path = tmp_path / "gateway-proof"
    path.write_text(f"{token_hex(32)}\n", encoding="ascii")
    monkeypatch.setenv("POCKET_GATEWAY_PROOF_FILE", str(path))
    return path


@pytest.fixture
def checks_file(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Path:
    path = tmp_path / "checks.json"
    path.write_text("[]", encoding="utf-8")
    monkeypatch.setenv("POCKET_CHECKS_FILE", str(path))
    return path


@pytest.fixture
def database_env(
    postgres: PostgresContainer,
    monkeypatch: pytest.MonkeyPatch,
    owner_login: str,
    worker_token: str,
    gateway_proof_file: Path,
) -> None:
    monkeypatch.setenv("POCKET_DB_HOST", postgres.get_container_host_ip())
    monkeypatch.setenv("POCKET_DB_PORT", str(postgres.get_exposed_port(postgres.port)))
    monkeypatch.setenv("POCKET_DB_NAME", postgres.dbname)
    monkeypatch.setenv("POCKET_DB_USER", postgres.username)
    monkeypatch.setenv("POCKET_DB_PASSWORD", postgres.password)


@pytest.fixture
def migrated_db(database_env: None) -> None:
    command.upgrade(Config(str(Path(__file__).resolve().parents[1] / "alembic.ini")), "head")


@pytest.fixture
async def isolated_db(migrated_db: None) -> None:
    engine = create_engine(Settings())
    try:
        async with engine.begin() as connection:
            format_table = connection.dialect.identifier_preparer.format_table
            tables = ", ".join(format_table(table) for table in Base.metadata.tables.values())
            await connection.exec_driver_sql(f"TRUNCATE {tables} RESTART IDENTITY")
            # Recreate the singleton rows normally seeded by Alembic.
            await connection.execute(insert(Installation).values(id=True))
            await connection.execute(insert(AuthAccount).values(id=True, user_handle=uuid4()))
    finally:
        await engine.dispose()


@asynccontextmanager
async def running_asgi(
    app: ASGIApp, *, tls: tuple[Path, Path] | None = None
) -> AsyncIterator[httpx.AsyncClient]:
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        config = uvicorn.Config(
            app,
            http="h11",
            lifespan="on",
            log_level="warning",
            ssl_certfile=tls[0] if tls else None,
            ssl_keyfile=tls[1] if tls else None,
        )
        server = uvicorn.Server(config)
        serving = asyncio.create_task(server.serve(sockets=[listener]))
        try:
            async with asyncio.timeout(5):
                while not server.started:
                    if serving.done():
                        await serving
                        raise RuntimeError("Uvicorn stopped before listening")
                    await asyncio.sleep(0.01)
            async with httpx.AsyncClient(
                base_url=f"{'https' if tls else 'http'}://127.0.0.1:{port}",
                timeout=5,
                trust_env=False,
                verify=ssl.create_default_context(cafile=str(tls[0])) if tls else True,
            ) as client:
                yield client
        finally:
            server.should_exit = True
            await serving


@asynccontextmanager
async def running_http_server(
    *,
    clock: Clock = now_utc,
    poll_seconds: float = 0.02,
    suspension_time: Callable[[], float] = suspended_seconds,
) -> AsyncIterator[httpx.AsyncClient]:
    app = create_app(clock=clock, poll_seconds=poll_seconds, suspension_time=suspension_time)
    async with running_asgi(app) as client:
        client.headers.update(
            {
                "X-Pocket-Zone": "private",
                "X-Pocket-Gateway-Proof": Settings().read_gateway_proof().decode("ascii"),
            }
        )
        yield client


@dataclass
class ProviderRequest:
    channel: Channel
    body: dict[str, JsonValue]
    authorization: str | None
    idempotency_key: str | None

    @property
    def message(self) -> str:
        text = self.body["text"]
        assert isinstance(text, str)
        return text


@dataclass
class FakeProviders:
    requests: list[ProviderRequest] = field(default_factory=list)
    email_status_codes: deque[int] = field(default_factory=deque)


@pytest.fixture
async def fake_providers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> AsyncIterator[FakeProviders]:
    # Use real HTTP; tests must not send real Telegram messages or email.
    providers = FakeProviders()
    app = FastAPI()

    async def record(request: Request, channel: Channel) -> None:
        providers.requests.append(
            ProviderRequest(
                channel,
                await request.json(),
                request.headers.get("Authorization"),
                request.headers.get("Idempotency-Key"),
            )
        )

    @app.post("/bot123:test-telegram-token/sendMessage")
    async def telegram(request: Request) -> dict[str, bool]:
        await record(request, "telegram")
        return {"ok": True}

    @app.post("/emails")
    async def email(request: Request) -> JSONResponse:
        await record(request, "email")
        code = providers.email_status_codes.popleft() if providers.email_status_codes else 200
        body = {"id": "local-email"} if code < 300 else {"message": "Private provider detail"}
        return JSONResponse(body, status_code=code)

    for name, value in {
        "telegram_bot_token": "123:test-telegram-token",
        "telegram_chat_id": "456",
        "resend_api_key": "test-resend-key",
    }.items():
        (tmp_path / name).write_text(f"{value}\n")
    monkeypatch.setenv("POCKET_ALERT_SECRETS_DIR", str(tmp_path))
    monkeypatch.setenv(
        "POCKET_ALERTS_FILE", str(Path(__file__).resolve().parents[2] / "alerts.example.json")
    )
    async with running_asgi(app) as upstream:
        monkeypatch.setenv("POCKET_TELEGRAM_BASE_URL", str(upstream.base_url))
        monkeypatch.setenv("POCKET_RESEND_BASE_URL", str(upstream.base_url))
        yield providers


@pytest.fixture
def http_server(
    isolated_db: None, checks_file: Path, fake_providers: FakeProviders
) -> Callable[[], AbstractAsyncContextManager[httpx.AsyncClient]]:
    return running_http_server


@pytest.fixture
async def http_client(
    http_server: Callable[[], AbstractAsyncContextManager[httpx.AsyncClient]],
) -> AsyncIterator[httpx.AsyncClient]:
    async with http_server() as client:
        yield client
