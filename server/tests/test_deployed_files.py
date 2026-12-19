import asyncio
import json
from collections.abc import AsyncIterator
from hashlib import sha256
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import FastAPI, Request, Response
from pydantic import JsonValue

from pocket.domain.checks import Evidence
from tests.conftest import FakeProviders, running_asgi, running_http_server
from tests.test_alerts import ManualClock, submit, wait_for_alert_poll
from tests.test_checks import check_definition, worker_headers, write_catalog
from tests.test_collector import PIN
from tests.test_collector import report as collector_report
from tests.test_reports import (
    overview_item,
    report_body,
    report_definition,
    report_detail,
    report_post,
)
from tests.test_reports import report_tokens as report_tokens

HOMELAB = "homelab-deployed-files"
VPS = "vps-deployed-files"
MAIN = "~local-user/.config/example.conf"
SECOND = "/etc/example.conf"
EXTRA = "/etc/deprecated.conf"
SOURCE = "example-config:hosts/example-host/etc/example.conf"


@pytest.fixture
async def manifest_file(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, owner_login: str
) -> AsyncIterator[Path]:
    path = tmp_path / "manifest.json"
    app = FastAPI()

    @app.get("/internal/deployed-files/manifest")
    async def manifest(request: Request) -> Response:
        if request.headers.get("Tailscale-User-Login") != owner_login:
            return Response(status_code=403)
        try:
            return Response(path.read_bytes(), media_type="application/json")
        except FileNotFoundError:
            return Response(status_code=503)

    async with running_asgi(app) as upstream:
        monkeypatch.setenv(
            "POCKET_DRIFT_MANIFEST_URL", f"{upstream.base_url}/internal/deployed-files/manifest"
        )
        monkeypatch.setenv("POCKET_DRIFT_MANIFEST_POLL_SECONDS", "0.05")
        yield path


def actual(path: Path) -> Evidence | None:
    if not path.exists():
        return None
    stats = path.stat()
    return {
        "sha256": sha256(path.read_bytes()).hexdigest(),
        "size": stats.st_size,
        "mode": f"{stats.st_mode & 0o7777:04o}",
        "owner": stats.st_uid,
        "mtime": stats.st_mtime_ns // 1_000_000_000,
    }


def expected(contents: bytes) -> Evidence:
    return {"sha256": sha256(contents).hexdigest(), "source": SOURCE}


def manifest_write(path: Path, manifest: Evidence) -> None:
    next_manifest = path.with_suffix(".next")
    next_manifest.write_text(json.dumps(manifest))
    next_manifest.replace(path)


async def wait_for_drift(
    client: httpx.AsyncClient, login: str, check: str, status: str, *, available: bool = True
) -> dict[str, Any]:
    async with asyncio.timeout(4):
        while True:
            detail = await report_detail(client, login, check)
            if detail["status"] == status and detail["manifest_available"] is available:
                return detail
            await asyncio.sleep(0.02)


async def test_report_comparison_and_manifest_outage_recovery(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    report_tokens: dict[str, str],
    manifest_file: Path,
    tmp_path: Path,
) -> None:
    catalog = {
        **report_definition(HOMELAB, schedule="every 3600s", grace=1800),
        "group": "Deployed files",
        "severity": "low",
        "drift_host": "homelab",
    }
    write_catalog(checks_file, catalog)
    clock = ManualClock("2026-01-02T13:00:00Z")
    managed, other, extra = (tmp_path / name for name in ("main", "other", "extra"))
    managed.write_bytes(b"original")
    other.write_bytes(b"companion")

    async def post(client: httpx.AsyncClient) -> Evidence:
        clock.advance(1)
        files: dict[str, JsonValue] = {
            MAIN: actual(managed),
            SECOND: actual(other),
            EXTRA: actual(extra),
        }
        body = report_body(clock()) | {"evidence": {"files": files}}
        response = await report_post(client, report_tokens["homelab"], body, HOMELAB)
        assert response.status_code == 204, response.text
        return body

    manifest_write(
        manifest_file, {"homelab": {MAIN: expected(b"original"), SECOND: expected(b"companion")}}
    )
    async with running_http_server(clock=clock) as client:
        assert (await wait_for_drift(client, owner_login, HOMELAB, "stale"))["history"] == []
        clean_report = await post(client)
        assert (await wait_for_drift(client, owner_login, HOMELAB, "ok"))["incidents"] == []
        assert (
            await report_post(client, report_tokens["workstation"], clean_report, HOMELAB)
        ).status_code == 403
        invalid = clean_report | {"evidence": {"files": {MAIN: {"contents": "not a hash"}}}}
        assert (
            await report_post(client, report_tokens["homelab"], invalid, HOMELAB)
        ).status_code == 422

        managed.write_bytes(b"new install")
        other.unlink()
        extra.write_bytes(b"unlisted")
        await post(client)
        warned = await wait_for_drift(client, owner_login, HOMELAB, "warn")
        mismatches = {item["path"]: item for item in warned["history"][0]["evidence"]["mismatches"]}
        assert mismatches[MAIN] == {
            "path": MAIN,
            "reason": "changed",
            "source": SOURCE,
            "expected_sha256": expected(b"original")["sha256"],
            "actual_sha256": expected(b"new install")["sha256"],
            "actual": actual(managed),
        }
        assert mismatches[SECOND]["actual_sha256"] is None
        assert mismatches[SECOND]["reason"] == "missing"
        assert mismatches[EXTRA]["expected_sha256"] is None
        assert mismatches[EXTRA]["reason"] == "not in manifest"
        assert warned["incidents"][0]["severity"] == "low"
        assert warned["incidents"][0]["first_problem"]["status"] == "warn"
        clock.advance(121)
        await wait_for_alert_poll(clock)
        assert not fake_providers.requests

        manifest_file.unlink()
        offline = await wait_for_drift(client, owner_login, HOMELAB, "warn", available=False)
        assert offline["history"][0] == warned["history"][0]
        other.write_bytes(b"companion")
        extra.unlink()
        await post(client)
        await report_post(client, report_tokens["homelab"], clean_report, HOMELAB)
        offline_board = await overview_item(client, owner_login, HOMELAB)
        assert (offline_board["status"], offline_board["manifest_available"]) == ("warn", False)

    async with running_http_server(clock=clock) as client:
        await wait_for_drift(client, owner_login, HOMELAB, "warn", available=False)
        manifest_write(
            manifest_file,
            {"homelab": {MAIN: expected(b"new install"), SECOND: expected(b"companion")}},
        )
        fixed = await wait_for_drift(client, owner_login, HOMELAB, "ok")
        assert fixed["history"][0]["evidence"]["mismatches"] == []
        assert fixed["incidents"][0]["closed_at"] is not None
        clock.advance(121)
        await wait_for_alert_poll(clock)
        assert not fake_providers.requests


async def test_vps_drift_uses_the_collector_without_affecting_other_rules(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    worker_token: str,
    manifest_file: Path,
    tmp_path: Path,
) -> None:
    clock = ManualClock("2026-01-02T13:00:00Z")
    collector = "vps-collector"
    write_catalog(
        checks_file,
        check_definition(collector, interval=300)
        | {
            "type": "collector",
            "target": "ssh.example.test:22022",
            "ssh_user": "pocket-monitor",
            "ssh_host_key": PIN,
        },
        check_definition(VPS, group="Deployed files", interval=300)
        | {
            "type": "collector-rule",
            "target": collector,
            "severity": "low",
            "drift_host": "vps-1",
        },
        check_definition("vps-disk", interval=300)
        | {
            "type": "collector-rule",
            "target": collector,
            "rule": "disk",
        },
    )
    path = "/usr/local/bin/pocket-collect"
    file = tmp_path / "collector"
    file.write_bytes(b"collector")
    manifest_write(manifest_file, {"vps-1": {path: expected(b"collector")}})
    async with running_http_server(clock=clock) as client:
        await wait_for_drift(client, owner_login, VPS, "stale")
        response = await client.get("/internal/worker/checks", headers=worker_headers(worker_token))
        assert [definition["id"] for definition in response.json()] == [collector]
        payload = collector_report(clock)
        await submit(client, worker_token, collector, clock, "ok", payload)
        assert (await report_detail(client, owner_login, "vps-disk"))["status"] == "ok"
        assert (await report_detail(client, owner_login, VPS))["history"] == []
        clock.advance(1)
        payload["deployed_files"] = {"files": {path: actual(file)}}
        await submit(client, worker_token, collector, clock, "ok", payload)
        await wait_for_drift(client, owner_login, VPS, "ok")
        clock.advance(1)
        file.write_bytes(b"changed collector")
        payload["deployed_files"] = {"files": {path: actual(file)}}
        await submit(client, worker_token, collector, clock, "ok", payload)
        await wait_for_drift(client, owner_login, VPS, "warn")
        assert (await report_detail(client, owner_login, collector))["status"] == "ok"
