import asyncio
import json
import os
import socket
import subprocess
from collections.abc import AsyncIterator, Iterator
from contextlib import AbstractAsyncContextManager, contextmanager
from datetime import datetime, timedelta
from hashlib import sha256
from pathlib import Path
from secrets import token_hex
from time import monotonic, time
from typing import Any

import httpx
import pytest
from starlette.middleware.base import BaseHTTPMiddleware, RequestResponseEndpoint
from starlette.requests import Request
from starlette.responses import Response
from starlette.types import Receive, Scope, Send

from pocket.api.main import create_app
from pocket.config import Settings
from pocket.domain.checks import Evidence, ProbeStatus
from tests.conftest import FakeProviders, running_asgi, running_http_server
from tests.test_alerts import (
    ManualClock,
    assert_no_open_alerts,
    running_resume_server,
    submit,
    wait_for_alert_poll,
    wait_for_messages,
)
from tests.test_checks import (
    WORKER_CHECKS,
    check_definition,
    owner_headers,
    worker_headers,
    write_catalog,
)
from tests.test_checks import submission as worker_submission

REPORT_SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "host" / "pocket-report"


def running_report_gateway(
    clock: ManualClock, tls: tuple[Path, Path], delivered: list[datetime] | None = None
) -> AbstractAsyncContextManager[httpx.AsyncClient]:
    app = create_app(clock=clock, poll_seconds=0.02)
    proof_header = b"x-pocket-gateway-proof"
    proof = Settings().read_gateway_proof()

    async def private_gateway(scope: Scope, receive: Receive, send: Send) -> None:
        # The report script only sends its bearer token; emulate the gateway headers.
        if scope["type"] == "http":
            headers = [
                (name, value)
                for name, value in scope["headers"]
                if name not in {b"x-pocket-zone", proof_header}
            ]
            headers.extend(((b"x-pocket-zone", b"private"), (proof_header, proof)))
            scope = {**scope, "headers": headers}
        await app(scope, receive, send)

    if delivered is None:
        return running_asgi(private_gateway, tls=tls)

    async def record_report(request: Request, call_next: RequestResponseEndpoint) -> Response:
        if request.method != "POST":
            return await call_next(request)
        body = await request.json()
        response = await call_next(request)
        if response.status_code == 204:
            delivered.append(datetime.fromisoformat(body["ended_at"]))
        return response

    return running_asgi(BaseHTTPMiddleware(private_gateway, dispatch=record_report), tls=tls)


async def run_reporter(
    url: str, token_file: Path, cert: Path, *args: str, spool: Path | None = None
) -> tuple[int, bytes]:
    assert url.startswith("https://127.0.0.1:")
    env = os.environ | {"CURL_CA_BUNDLE": str(cert), "POCKET_REPORT_TOKEN_FILE": str(token_file)}
    if spool is not None:
        env["POCKET_REPORT_SPOOL_DIR"] = str(spool)
    # The installed command has no origin override. Replace only its file reader
    # in this subprocess; the rest of the script uses real curl and TLS on loopback.
    process = await asyncio.create_subprocess_exec(
        "/bin/bash",
        "-c",
        'source "$1"; fixture_url=${2%/}; shift 2; '
        'report_origin() { printf "%s" "$fixture_url"; }; main "$@"',
        "_",
        str(REPORT_SCRIPT),
        url,
        *args,
        env=env,
        stderr=asyncio.subprocess.PIPE,
    )
    async with asyncio.timeout(15):
        _, stderr = await process.communicate()
    assert process.returncode is not None
    return process.returncode, stderr


def spool_args(body: Evidence) -> tuple[str, ...]:
    return (
        "--spool",
        "homelab-backup",
        str(body["status"]),
        str(body["started_at"]),
        str(body["ended_at"]),
        str(body["summary"]),
        json.dumps(body["evidence"]),
        "17",
    )


def spool_body(ended: datetime) -> Evidence:
    body = report_body(ended)
    for key, value in (("started_at", ended - timedelta(seconds=2)), ("ended_at", ended)):
        body[key] = value.strftime("%Y-%m-%dT%H:%M:%SZ")
    return body


async def stall_connection(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
    try:
        await reader.read()
    finally:
        writer.close()
        await writer.wait_closed()


@pytest.fixture
def report_tls(tmp_path: Path) -> tuple[Path, Path]:
    cert, key = (tmp_path / name for name in ("report-cert.pem", "report-key.pem"))
    subprocess.run(
        [
            "openssl",
            "req",
            "-x509",
            "-newkey",
            "ec",
            "-pkeyopt",
            "ec_paramgen_curve:P-256",
            "-nodes",
            "-days",
            "1",
            "-subj",
            "/CN=localhost",
            "-addext",
            "subjectAltName=IP:127.0.0.1",
            "-out",
            str(cert),
            "-keyout",
            str(key),
        ],
        check=True,
        stderr=subprocess.DEVNULL,
        timeout=5,
    )
    return cert, key


@pytest.fixture
def report_token_file(tmp_path: Path, report_tokens: dict[str, str]) -> Path:
    token_file = tmp_path / "token"
    token_file.touch(mode=0o600)
    token_file.write_text(report_tokens["homelab"] + "\n")
    return token_file


@pytest.fixture
def spool(tmp_path: Path) -> Path:
    path = tmp_path / "spool"
    path.mkdir(mode=0o700)
    return path


@contextmanager
def unreachable_url() -> Iterator[str]:
    with socket.socket() as listener:
        # Reserve a port without listening so no other service can answer the reporter.
        listener.bind(("127.0.0.1", 0))
        yield f"https://127.0.0.1:{listener.getsockname()[1]}"


async def test_real_spool_queues_private_payload_and_preserves_job_exit_when_tls_stalls(
    report_token_file: Path,
    report_tls: tuple[Path, Path],
    report_tokens: dict[str, str],
    spool: Path,
) -> None:
    body = spool_body(ManualClock("2026-01-02T13:00:00Z")())
    stalled = await asyncio.start_server(stall_connection, "127.0.0.1", 0)
    async with stalled:
        url = f"https://127.0.0.1:{stalled.sockets[0].getsockname()[1]}"
        start = monotonic()
        assert await run_reporter(
            url, report_token_file, report_tls[0], *spool_args(body), spool=spool
        ) == (
            17,
            b"pocket-report: queued homelab-backup\n",
        )
        assert monotonic() - start < 3
    (queued,) = spool.glob("*.json")
    data = queued.read_text()
    assert queued.stat().st_mode & 0o777 == 0o600
    assert json.loads(data) == body
    assert report_tokens["homelab"] not in data


async def test_real_spool_drops_expired_and_retries_rejected_reports_oldest_first(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    report_tokens: dict[str, str],
    report_token_file: Path,
    report_tls: tuple[Path, Path],
    spool: Path,
) -> None:
    clock = ManualClock("2026-01-02T13:00:00Z")
    write_catalog(checks_file, report_definition())
    newest, oldest, expired = (
        spool_body(clock() - timedelta(seconds=offset)) for offset in (0, 10, 20)
    )
    with unreachable_url() as url:
        for body in (newest, oldest, expired):
            assert await run_reporter(
                url, report_token_file, report_tls[0], *spool_args(body), spool=spool
            ) == (
                17,
                b"pocket-report: queued homelab-backup\n",
            )
    expired_file, oldest_file, newest_file = sorted(spool.glob("*.json"))
    cutoff = time() - timedelta(days=7).total_seconds()
    os.utime(expired_file, (cutoff - 60, cutoff - 60))
    os.utime(oldest_file, (cutoff + 60, cutoff + 60))

    delivered: list[datetime] = []
    async with running_report_gateway(clock, report_tls, delivered) as client:
        url = str(client.base_url)
        report_token_file.write_text(report_tokens["workstation"] + "\n")
        code, stderr = await run_reporter(
            url, report_token_file, report_tls[0], "--flush", spool=spool
        )
        assert code != 0
        assert b"dropped expired report " in stderr
        assert b"flush deferred at homelab-backup" in stderr
        assert sorted(spool.glob("*.json")) == [oldest_file, newest_file]
        assert (await report_detail(client, owner_login))["history"] == []

        report_token_file.write_text(report_tokens["homelab"] + "\n")
        assert await run_reporter(
            url, report_token_file, report_tls[0], "--flush", spool=spool
        ) == (0, b"")
        assert not list(spool.glob("*.json"))
        oldest_at = datetime.fromisoformat(str(oldest["ended_at"]))
        newest_at = datetime.fromisoformat(str(newest["ended_at"]))
        assert delivered == [oldest_at, newest_at]
        history = (await report_detail(client, owner_login))["history"]
        assert [datetime.fromisoformat(run["ran_at"]) for run in history] == [newest_at, oldest_at]


@pytest.fixture
def report_tokens(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, str]:
    tokens = {host: token_hex(32) for host in ("homelab", "workstation")}
    hashes = tmp_path / "report-token-hashes.json"
    hashes.write_text(
        json.dumps({host: sha256(token.encode()).hexdigest() for host, token in tokens.items()})
    )
    monkeypatch.setenv("POCKET_REPORT_TOKEN_HASHES_FILE", str(hashes))
    return tokens


def report_definition(
    check_id: str = "homelab-backup",
    *,
    host: str = "homelab",
    schedule: str = "daily 00:15 America/Sao_Paulo",
    grace: int = 7200,
    max_age: int | None = None,
) -> Evidence:
    definition: Evidence = {
        "id": check_id,
        "name": check_id.replace("-", " ").title(),
        "group": "backups",
        "type": "report",
        "severity": "high",
        "report_host": host,
        "report_schedule": schedule,
        "report_grace_seconds": grace,
    }
    if max_age is not None:
        definition["report_max_age_seconds"] = max_age
    return definition


def report_body(
    ended_at: datetime, status: ProbeStatus = "ok", *, summary: str = "Backup finished"
) -> Evidence:
    return {
        "status": status,
        "summary": summary,
        "started_at": (ended_at - timedelta(seconds=2, milliseconds=7)).isoformat(),
        "ended_at": ended_at.isoformat(),
        "evidence": {"snapshot": "07a15", "bytes_added": 4096},
    }


async def report_post(
    client: httpx.AsyncClient, token: str, body: Evidence, check_id: str = "homelab-backup"
) -> httpx.Response:
    return await client.post(f"/api/reports/{check_id}", headers=worker_headers(token), json=body)


async def report_detail(
    client: httpx.AsyncClient, login: str, check_id: str = "homelab-backup"
) -> dict[str, Any]:
    response = await client.get(f"/api/checks/{check_id}", headers=owner_headers(login))
    response.raise_for_status()
    detail: dict[str, Any] = response.json()
    return detail


async def overview_item(
    client: httpx.AsyncClient, login: str, check_id: str = "homelab-backup"
) -> dict[str, Any]:
    response = await client.get("/api/checks", headers=owner_headers(login))
    response.raise_for_status()
    item: dict[str, Any] = next(
        item
        for group in response.json()["groups"]
        for item in group["checks"]
        if item["id"] == check_id
    )
    return item


async def wait_for_incident(
    client: httpx.AsyncClient, login: str, check_id: str = "homelab-backup"
) -> dict[str, Any]:
    async with asyncio.timeout(4):
        while not (incidents := (await report_detail(client, login, check_id))["incidents"]):
            await asyncio.sleep(0.02)
    assert isinstance(incidents, list)
    (incident,) = incidents
    assert isinstance(incident, dict)
    assert incident["closed_at"] is None
    return incident


@pytest.fixture
def report_clock() -> ManualClock:
    return ManualClock("2026-01-02T13:00:00Z")


@pytest.fixture
async def report_client(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    report_tokens: dict[str, str],
    report_clock: ManualClock,
) -> AsyncIterator[httpx.AsyncClient]:
    write_catalog(
        checks_file,
        report_definition(),
        report_definition("workstation-backup", host="workstation"),
        check_definition("web"),
    )
    async with running_http_server(clock=report_clock) as client:
        yield client


async def test_report_ingest_rejects_missing_and_invalid_bearers(
    report_client: httpx.AsyncClient,
    report_clock: ManualClock,
    owner_login: str,
    worker_token: str,
    report_tokens: dict[str, str],
) -> None:
    homelab = report_tokens["homelab"]
    for headers in (
        owner_headers(owner_login),
        worker_headers(worker_token),
        worker_headers("0" * 64),
        worker_headers(homelab.upper()),
        [("Authorization", f"Bearer {homelab}")] * 2,
    ):
        response = await report_client.post(
            "/api/reports/homelab-backup", headers=headers, json=report_body(report_clock())
        )
        assert response.status_code == 401
        assert response.headers["www-authenticate"] == "Bearer"
        assert response.headers["cache-control"] == "no-store"


async def test_report_tokens_are_scoped_to_their_own_hosts_report_checks(
    report_client: httpx.AsyncClient, report_clock: ManualClock, report_tokens: dict[str, str]
) -> None:
    body = report_body(report_clock())
    homelab = report_tokens["homelab"]
    workstation = report_tokens["workstation"]
    assert (await report_post(report_client, workstation, body)).status_code == 403
    assert (
        await report_post(report_client, homelab, body, "workstation-backup")
    ).status_code == 403
    assert (await report_post(report_client, homelab, body, "web")).status_code == 404
    assert (await report_post(report_client, homelab, body, "unknown")).status_code == 404


async def test_report_tokens_cannot_read_owner_or_worker_endpoints(
    report_client: httpx.AsyncClient, report_tokens: dict[str, str]
) -> None:
    reporter = worker_headers(report_tokens["homelab"])
    for path in ("/api/checks", "/api/checks/homelab-backup", "/api/alerts"):
        assert (await report_client.get(path, headers=reporter)).status_code == 403
    assert (await report_client.get(WORKER_CHECKS, headers=reporter)).status_code == 401


async def test_worker_cannot_schedule_or_update_report_checks(
    report_client: httpx.AsyncClient,
    report_clock: ManualClock,
    owner_login: str,
    worker_token: str,
) -> None:
    worker = worker_headers(worker_token)
    catalog = (await report_client.get(WORKER_CHECKS, headers=worker)).json()
    assert [item["id"] for item in catalog] == ["web"]
    attempt = await report_client.post(
        f"{WORKER_CHECKS}/homelab-backup/results",
        headers=worker,
        json=worker_submission(report_clock(), "fail"),
    )
    assert attempt.status_code == 404
    assert (await report_detail(report_client, owner_login))["history"] == []


async def test_concurrent_report_redelivery_records_only_one_run(
    report_client: httpx.AsyncClient,
    report_clock: ManualClock,
    owner_login: str,
    report_tokens: dict[str, str],
) -> None:
    body = report_body(report_clock())
    homelab = report_tokens["homelab"]
    retries = await asyncio.gather(*(report_post(report_client, homelab, body) for _ in range(3)))
    assert all(response.status_code == 204 for response in retries)
    (run,) = (await report_detail(report_client, owner_login))["history"]
    assert run["status"] == run["probe_status"] == "ok"
    assert run["evidence"] == body["evidence"]
    assert run["summary"] == body["summary"]
    assert run["duration_ms"] == 2007
    assert datetime.fromisoformat(run["started_at"]) == report_clock() - timedelta(
        milliseconds=2007
    )
    assert datetime.fromisoformat(run["ran_at"]) == report_clock()
    item = await overview_item(report_client, owner_login)
    assert item["type"] == "report"
    assert datetime.fromisoformat(item["last_success_at"]) == report_clock()
    assert item["last_error"] is None


async def test_report_redelivery_does_not_hide_a_later_failure_or_update_worker_health(
    report_client: httpx.AsyncClient,
    report_clock: ManualClock,
    owner_login: str,
    report_tokens: dict[str, str],
) -> None:
    homelab = report_tokens["homelab"]
    success = report_body(report_clock())
    assert (await report_post(report_client, homelab, success)).status_code == 204
    report_clock.advance(10)
    failure = report_body(report_clock(), "fail", summary="Repository lock unavailable")
    assert (await report_post(report_client, homelab, failure)).status_code == 204
    assert (await report_post(report_client, homelab, success)).status_code == 204
    assert (await report_post(report_client, homelab, failure)).status_code == 204
    detail = await report_detail(report_client, owner_login)
    assert detail["status"] == "fail"
    assert [entry["status"] for entry in detail["history"]] == ["fail", "ok"]
    (incident,) = detail["incidents"]
    assert datetime.fromisoformat(incident["opened_at"]) == report_clock()
    assert incident["first_problem"]["summary"] == "Repository lock unavailable"
    assert (await overview_item(report_client, owner_login))["last_error"] == failure["summary"]
    assert (await report_detail(report_client, owner_login, "pocket-worker"))["history"] == []


async def test_invalid_report_bodies_are_bounded_and_do_not_change_state(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    report_tokens: dict[str, str],
) -> None:
    clock = ManualClock("2026-01-02T13:00:00Z")
    write_catalog(checks_file, report_definition())
    body = report_body(clock())
    async with running_http_server(clock=clock) as client:
        token = report_tokens["homelab"]
        invalid: list[Evidence] = [
            {**body, "status": "stale"},
            {**body, "summary": ""},
            {**body, "summary": "a" * 1025},
            {**body, "summary": "bad\x00summary"},
            {**body, "extra": "rejected"},
            {**body, "evidence": []},
            {**body, "evidence": {"large": "a" * 4096}},
            {**body, "evidence": {"bad\x00key": [True]}},
            {**body, "started_at": "2026-01-02T12:59:00"},
            {**body, "started_at": "2026-01-02T09:59:00-03:00"},
            {**body, "started_at": 1767358800},
            {**body, "started_at": (clock() + timedelta(seconds=1)).isoformat()},
            {**body, "started_at": (clock() - timedelta(days=25)).isoformat()},
            report_body(clock() - timedelta(days=30, seconds=1)),
            report_body(clock() + timedelta(seconds=31)),
        ]
        for invalid_body in invalid:
            response = await report_post(client, token, invalid_body)
            assert response.status_code == 422, response.text
        for content, expected in ((b"not json", 422), (b" " * (32768 + 1), 413)):
            response = await client.post(
                "/api/reports/homelab-backup", headers=worker_headers(token), content=content
            )
            assert response.status_code == expected
        detail = await report_detail(client, owner_login)
        assert detail["history"] == detail["incidents"] == []
        assert detail["status"] == "stale"


async def test_late_daily_report_groups_an_alert_then_recovers_on_next_success(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    report_tokens: dict[str, str],
) -> None:
    clock = ManualClock("2026-01-02T03:30:00Z")
    write_catalog(checks_file, report_definition(max_age=93600))
    async with running_http_server(clock=clock) as client:
        token = report_tokens["homelab"]
        assert (await report_post(client, token, report_body(clock()))).status_code == 204
        # 00:15 São Paulo is 03:15 UTC; its next grace ends before the age cap.
        clock.now = datetime.fromisoformat("2026-01-03T05:14:59Z")
        assert (await report_detail(client, owner_login))["status"] == "ok"
        clock.advance(1)
        assert (await report_detail(client, owner_login))["status"] == "fail"
        opened = await wait_for_incident(client, owner_login)
        assert datetime.fromisoformat(opened["opened_at"]) == clock()
        assert opened["first_problem"]["status"] == "fail"
        evidence = opened["first_problem"]["evidence"]
        assert datetime.fromisoformat(evidence["report_due_at"]) == clock()
        item = await overview_item(client, owner_login)
        assert item["last_error"] == "Scheduled run report is late"

        clock.advance(120)
        alerts = await wait_for_messages(fake_providers, "Opened (1)", 2)
        assert all("Scheduled run report is late" in message.message for message in alerts)
        assert (await report_post(client, token, report_body(clock()))).status_code == 204
        detail = await report_detail(client, owner_login)
        assert detail["status"] == "ok"
        assert [run["status"] for run in detail["history"]] == ["ok", "ok"]
        (closed,) = detail["incidents"]
        assert closed["id"] == opened["id"]
        assert datetime.fromisoformat(closed["closed_at"]) == clock()
        item = await overview_item(client, owner_login)
        assert datetime.fromisoformat(item["last_success_at"]) == clock()
        assert item["last_error"] == "Scheduled run report is late"
        clock.advance(120)
        await wait_for_messages(fake_providers, "Recovered (1)", 2)


@pytest.mark.parametrize("status", ["ok", "warn"])
async def test_on_time_replay_retracts_an_unannounced_late_incident(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    report_tokens: dict[str, str],
    status: ProbeStatus,
) -> None:
    clock = ManualClock("2026-01-02T04:01:00Z")
    write_catalog(
        checks_file, report_definition(schedule="daily 01:00 America/Sao_Paulo", grace=3600)
    )
    token = report_tokens["homelab"]
    async with running_http_server(clock=clock) as client:
        assert (await report_post(client, token, report_body(clock()))).status_code == 204
        completed = clock() + timedelta(days=1)
        clock.now = completed + timedelta(hours=1)
        await wait_for_incident(client, owner_login)

        body = report_body(completed, status)
        assert (await report_post(client, token, body)).status_code == 204
        assert (await report_post(client, token, body)).status_code == 204
        detail = await report_detail(client, owner_login)
        assert detail["status"] == status
        assert detail["incidents"] == []
        latest, _ = detail["history"]
        assert datetime.fromisoformat(latest["started_at"]) == datetime.fromisoformat(
            str(body["started_at"])
        )
        assert datetime.fromisoformat(latest["ran_at"]) == completed
        item = await overview_item(client, owner_login)
        assert item["last_error"] is None
        last_success = completed if status == "ok" else completed - timedelta(days=1)
        assert datetime.fromisoformat(item["last_success_at"]) == last_success
        clock.advance(120)
        await wait_for_alert_poll(clock)
        await assert_no_open_alerts("homelab-backup")


async def test_replay_of_several_runs_does_not_open_an_incident_on_ingest(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    report_tokens: dict[str, str],
) -> None:
    clock = ManualClock("2026-01-02T04:01:00Z")
    write_catalog(
        checks_file, report_definition(schedule="daily 01:00 America/Sao_Paulo", grace=3600)
    )
    token = report_tokens["homelab"]
    async with running_resume_server(clock, poll_seconds=60) as client:
        assert (await report_post(client, token, report_body(clock()))).status_code == 204
        older = clock() + timedelta(days=1)
        newer = older + timedelta(days=1)
        clock.now = newer + timedelta(hours=2)
        assert (await report_post(client, token, report_body(older))).status_code == 204
        assert (await report_detail(client, owner_login))["incidents"] == []
        assert (await report_post(client, token, report_body(newer))).status_code == 204
        detail = await report_detail(client, owner_login)
        assert detail["status"] == "ok"
        assert detail["incidents"] == []
        assert [datetime.fromisoformat(run["ran_at"]) for run in detail["history"][:2]] == [
            newer,
            older,
        ]


async def test_old_report_cannot_recover_explicit_failure_during_restart_grace(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    report_tokens: dict[str, str],
) -> None:
    clock = ManualClock("2026-01-02T03:30:00Z")
    write_catalog(checks_file, report_definition())
    token = report_tokens["homelab"]
    old_but_newer = report_body(clock() + timedelta(seconds=1))
    async with running_http_server(clock=clock) as client:
        assert (await report_post(client, token, report_body(clock(), "fail"))).status_code == 204
        (failed,) = (await report_detail(client, owner_login))["incidents"]
    clock.advance(2 * 86400)
    async with running_http_server(clock=clock) as client:
        assert (await report_post(client, token, old_but_newer)).status_code == 204
        detail = await report_detail(client, owner_login)
        assert detail["status"] == "fail"
        (still_open,) = detail["incidents"]
        assert still_open["id"] == failed["id"]
        assert still_open["closed_at"] is None


async def test_late_incident_opens_after_restart_grace_and_requires_a_fresh_recovery(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    report_tokens: dict[str, str],
) -> None:
    clock = ManualClock("2026-01-02T03:30:00Z")
    write_catalog(checks_file, report_definition(max_age=93600))
    token = report_tokens["homelab"]
    old_but_newer = report_body(clock() + timedelta(seconds=1))
    async with running_http_server(clock=clock) as client:
        assert (await report_post(client, token, report_body(clock()))).status_code == 204
    clock.advance(2 * 86400)
    async with running_http_server(clock=clock) as client:
        clock.advance(7199)
        detail = await report_detail(client, owner_login)
        assert detail["status"] == "ok"
        assert detail["incidents"] == []
        clock.advance(1)
        opened = await wait_for_incident(client, owner_login)
        assert datetime.fromisoformat(opened["opened_at"]) == clock()

    clock.advance(1)
    async with running_http_server(clock=clock) as client:
        detail = await report_detail(client, owner_login)
        assert detail["status"] == "fail"
        assert detail["incidents"] == [opened]
        assert (await report_post(client, token, old_but_newer)).status_code == 204
        detail = await report_detail(client, owner_login)
        assert detail["status"] == "fail"
        assert detail["incidents"][0]["closed_at"] is None
        assert (await report_post(client, token, report_body(clock()))).status_code == 204
        assert (await report_detail(client, owner_login))["status"] == "ok"


async def test_persistent_reports_get_their_own_grace_after_suspend(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    report_tokens: dict[str, str],
) -> None:
    on_resume, missing = "homelab-backup", "missing-backup"
    grace = 180
    schedule = "daily 00:15 America/Sao_Paulo"
    write_catalog(
        checks_file,
        report_definition(on_resume, schedule=schedule, grace=grace),
        report_definition(missing, schedule=schedule, grace=grace),
    )
    # Both local overnight deadlines fall during the suspend.
    clock = ManualClock("2026-01-02T01:00:00Z")
    token = report_tokens["homelab"]
    async with running_resume_server(clock) as client:
        for check in (on_resume, missing):
            assert (
                await report_post(client, token, report_body(clock()), check)
            ).status_code == 204
        clock.suspend(8 * 3600)
        resumed = clock()
        await wait_for_alert_poll(clock)
        assert (await overview_item(client, owner_login, missing))["status"] == "ok"
        for check in (on_resume, missing):
            detail = await report_detail(client, owner_login, check)
            assert detail["status"] == "ok"
            assert detail["incidents"] == []
        await assert_no_open_alerts(on_resume, missing)

        clock.advance(grace - 1)
        assert (
            await report_post(client, token, report_body(clock()), on_resume)
        ).status_code == 204
        await wait_for_alert_poll(clock)
        assert (await report_detail(client, owner_login, missing))["incidents"] == []
        await assert_no_open_alerts(on_resume, missing)

        clock.advance(1)
        incident = await wait_for_incident(client, owner_login, missing)
        assert datetime.fromisoformat(incident["opened_at"]) == resumed + timedelta(seconds=grace)
        assert incident["first_problem"]["summary"] == "Scheduled run report is late"
        detail = await report_detail(client, owner_login, on_resume)
        assert detail["status"] == "ok"
        assert detail["incidents"] == []
        await assert_no_open_alerts(on_resume)


async def test_delayed_report_cannot_open_late_incident_before_resume_poll(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    report_tokens: dict[str, str],
) -> None:
    write_catalog(checks_file, report_definition(schedule="every 600s", grace=180))
    clock = ManualClock("2026-01-02T01:00:00Z")
    token = report_tokens["homelab"]
    async with running_resume_server(clock, poll_seconds=60) as client:
        assert (await report_post(client, token, report_body(clock()))).status_code == 204
        clock.advance(1)
        delayed = report_body(clock())
        clock.suspend(8 * 3600)

        # Read and deliver before the next scheduled maintenance pass.
        assert (await report_detail(client, owner_login))["status"] == "ok"
        assert (await report_post(client, token, delayed)).status_code == 204
        detail = await report_detail(client, owner_login)
        assert detail["status"] == "ok"
        assert detail["incidents"] == []
        await assert_no_open_alerts("homelab-backup")


async def test_worker_failure_and_recovery_cannot_move_report_deadline(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    worker_token: str,
    report_tokens: dict[str, str],
) -> None:
    clock = ManualClock("2026-01-02T13:00:00Z")
    write_catalog(
        checks_file, check_definition("web"), report_definition(schedule="every 600s", grace=30)
    )
    async with running_http_server(clock=clock) as client:
        token = report_tokens["homelab"]
        clock.advance(301)
        await wait_for_incident(client, owner_login, "pocket-worker")
        assert (await report_post(client, token, report_body(clock()))).status_code == 204
        assert (await report_detail(client, owner_login, "pocket-worker"))["status"] == "fail"
        clock.advance(629)
        result = await client.post(
            f"{WORKER_CHECKS}/web/results",
            headers=worker_headers(worker_token),
            json=worker_submission(clock()),
        )
        assert result.status_code == 204
        assert (await report_detail(client, owner_login))["status"] == "ok"
        assert (await report_detail(client, owner_login, "pocket-worker"))["status"] == "fail"
        clock.advance(1)
        await wait_for_incident(client, owner_login)
        assert (await report_detail(client, owner_login))["status"] == "fail"
        for step in (59, 60, 60, 60, 60):
            clock.advance(step)
            await submit(client, worker_token, "web", clock, "ok")
        assert (await report_detail(client, owner_login, "pocket-worker"))["status"] == "ok"
        assert (await report_detail(client, owner_login))["status"] == "fail"


async def test_daily_age_cap_and_timely_warning_are_distinct(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    report_tokens: dict[str, str],
) -> None:
    clock = ManualClock("2026-01-02T03:30:00Z")
    write_catalog(
        checks_file,
        report_definition(grace=10800, max_age=93600),
        report_definition("homelab-ssd", grace=10800, max_age=93600),
    )
    async with running_http_server(clock=clock) as client:
        token = report_tokens["homelab"]
        first_success = clock()
        for check in ("homelab-backup", "homelab-ssd"):
            response = await report_post(client, token, report_body(clock()), check)
            assert response.status_code == 204
        clock.advance(86400)
        warning = report_body(clock(), "warn", summary="SSD not mounted")
        assert (await report_post(client, token, warning, "homelab-ssd")).status_code == 204
        clock.advance(7199)
        assert (await report_detail(client, owner_login))["status"] == "ok"
        clock.advance(1)
        assert (await report_detail(client, owner_login))["status"] == "fail"
        await wait_for_incident(client, owner_login)
        ssd = await overview_item(client, owner_login, "homelab-ssd")
        assert ssd["status"] == "warn"
        assert datetime.fromisoformat(ssd["last_success_at"]) == first_success
        assert ssd["last_error"] is None
        assert (await report_detail(client, owner_login, "homelab-ssd"))["incidents"] == []
        clock.now = datetime.fromisoformat("2026-01-04T06:15:00Z")
        await wait_for_incident(client, owner_login, "homelab-ssd")
        assert (await report_detail(client, owner_login, "homelab-ssd"))["status"] == "fail"


@pytest.mark.parametrize(
    ("schedule", "start", "deadline"),
    [
        ("weekly Sun 04:00 America/Sao_Paulo", "2026-01-02T13:00:00Z", "2026-01-04T07:30:00Z"),
        (
            "daily 00:00,06:00,12:00,18:00 America/Sao_Paulo",
            "2026-01-02T19:00:00Z",
            "2026-01-02T21:30:00Z",
        ),
    ],
)
async def test_first_report_is_due_at_the_next_local_slot_plus_grace(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    schedule: str,
    start: str,
    deadline: str,
) -> None:
    clock = ManualClock(start)
    write_catalog(checks_file, report_definition(schedule=schedule, grace=1800))
    async with running_http_server(clock=clock) as client:
        clock.now = datetime.fromisoformat(deadline) - timedelta(seconds=1)
        detail = await report_detail(client, owner_login)
        assert detail["status"] == "stale"
        assert detail["incidents"] == []
        clock.advance(1)
        incident = await wait_for_incident(client, owner_login)
        assert incident["first_problem"]["evidence"]["last_run_at"] is None
        assert (await report_detail(client, owner_login))["status"] == "fail"


async def run_report_script(
    url: str, token_file: Path, cert: Path, now: datetime, job_exit: int
) -> tuple[int, bytes]:
    return await run_reporter(
        url,
        token_file,
        cert,
        "homelab-backup",
        "fail",
        (now - timedelta(seconds=3)).strftime("%Y-%m-%dT%H:%M:%SZ"),
        now.strftime("%Y-%m-%dT%H:%M:%SZ"),
        'Backup "failed"\nRetry next run',
        '{"items":{"db":false}}',
        str(job_exit),
    )


async def test_real_report_script_delivers_failure_evidence_and_preserves_job_exit(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    report_token_file: Path,
    report_tls: tuple[Path, Path],
    report_clock: ManualClock,
) -> None:
    write_catalog(checks_file, report_definition())
    async with running_report_gateway(report_clock, report_tls) as client:
        code, stderr = await run_report_script(
            str(client.base_url), report_token_file, report_tls[0], report_clock(), 17
        )
        assert code == 17 and stderr == b""
        (run,) = (await report_detail(client, owner_login))["history"]
        assert run["status"] == "fail"
        assert run["summary"] == 'Backup "failed"\nRetry next run'
        assert run["evidence"] == {"items": {"db": False}}
        assert run["duration_ms"] == 3000


async def test_real_report_script_preserves_job_exit_when_server_is_unreachable(
    report_token_file: Path, report_tls: tuple[Path, Path], report_clock: ManualClock
) -> None:
    with unreachable_url() as url:
        code, stderr = await run_report_script(
            url, report_token_file, report_tls[0], report_clock(), 17
        )
    assert code == 17
    assert stderr == b"pocket-report: could not deliver homelab-backup\n"
