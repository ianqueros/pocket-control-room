import asyncio
import json
from collections.abc import Callable
from contextlib import AbstractAsyncContextManager
from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx
import pytest
from pydantic import JsonValue
from sqlalchemy.ext.asyncio import async_sessionmaker

from pocket.config import Settings
from pocket.domain.checks import Evidence, ProbeStatus, load_definitions
from pocket.store import checks
from pocket.store.models import CheckResult
from pocket.store.session import create_engine

type HttpServer = Callable[[], AbstractAsyncContextManager[httpx.AsyncClient]]

WORKER_CHECKS = "/internal/worker/checks"
USER_CHECKS = "/api/checks"


def owner_headers(login: str) -> dict[str, str]:
    return {"Tailscale-User-Login": login}


def worker_headers(token: str) -> dict[str, str]:
    return {"Authorization": f"Bearer {token}"}


def check_definition(
    check_id: str, *, group: str = "Apps", interval: int = 60
) -> dict[str, JsonValue]:
    return {
        "id": check_id,
        "group": group,
        "name": check_id.replace("-", " ").title(),
        "type": "http",
        "target": "https://service.example.test/health",
        "interval_seconds": interval,
        "timeout_seconds": 1,
        "severity": "high",
    }


def write_catalog(path: Path, *definitions: dict[str, JsonValue]) -> None:
    path.write_text(json.dumps(definitions), encoding="utf-8")


def submission(
    ran_at: datetime, probe_status: ProbeStatus = "ok", *, evidence: Evidence | None = None
) -> dict[str, JsonValue]:
    return {
        "status": probe_status,
        "summary": f"Probe reported {probe_status}",
        "evidence": {} if evidence is None else evidence,
        "duration_ms": 17,
        "ran_at": ran_at.isoformat(),
    }


async def test_owner_and_worker_credentials_are_not_interchangeable(
    checks_file: Path, http_server: HttpServer, owner_login: str, worker_token: str
) -> None:
    check_id = "auth-boundary"
    write_catalog(checks_file, check_definition(check_id))
    owner = owner_headers(owner_login)
    worker = worker_headers(worker_token)
    worker_result = f"{WORKER_CHECKS}/{check_id}/results"
    async with http_server() as client:
        denied = await client.get(WORKER_CHECKS, headers=owner)
        assert denied.status_code == 401
        assert denied.headers["cache-control"] == "no-store"
        duplicate_auth = [("Authorization", worker["Authorization"])] * 2
        assert (await client.get(WORKER_CHECKS, headers=duplicate_auth)).status_code == 401
        assert (await client.get(WORKER_CHECKS, headers=worker_headers("wrong"))).status_code == 401

        body = submission(datetime.now(UTC))
        assert (await client.post(worker_result, headers=owner, json=body)).status_code == 401
        for path in (USER_CHECKS, f"{USER_CHECKS}/{check_id}"):
            assert (await client.get(path, headers=worker)).status_code == 403
            assert (await client.get(path, headers=owner)).status_code == 200

        catalog = await client.get(WORKER_CHECKS, headers=worker)
        assert catalog.status_code == 200
        assert catalog.headers["cache-control"] == "no-store"
        assert catalog.json()[0]["id"] == check_id
        assert catalog.json()[0]["last_run_at"] is None
        result = await client.post(worker_result, headers=worker, json=body)
        assert result.status_code == 204
        detail = await client.get(f"{USER_CHECKS}/{check_id}", headers=owner)
        assert detail.json()["status"] == "ok"
        assert len(detail.json()["history"]) == 1


async def test_debounce_stale_board_and_cursor_history(
    checks_file: Path, http_server: HttpServer, owner_login: str, worker_token: str
) -> None:
    check_id = "debounced"
    old_id = "old-run"
    network_id = "network-ready"
    write_catalog(
        checks_file,
        check_definition(check_id),
        {**check_definition(old_id, interval=2), "failures_to_fail": 1},
        check_definition(network_id, group="Network"),
    )
    owner = owner_headers(owner_login)
    worker = worker_headers(worker_token)
    evidence: Evidence = {"http_status": 503, "checks": {"jobs": ["busy", False, None]}}
    async with http_server() as client:
        now = datetime.now(UTC)
        board = await client.get(USER_CHECKS, headers=owner)
        assert board.status_code == 200
        assert board.json()["status"] == "stale"
        initial = await client.get(f"{USER_CHECKS}/{check_id}", headers=owner)
        assert initial.json()["status"] == "stale"
        assert initial.json()["history"] == []

        for case_id, body in (
            (network_id, submission(now)),
            (old_id, submission(now - timedelta(seconds=6), "fail")),
        ):
            response = await client.post(
                f"{WORKER_CHECKS}/{case_id}/results", headers=worker, json=body
            )
            assert response.status_code == 204

        old_detail = await client.get(f"{USER_CHECKS}/{old_id}", headers=owner)
        assert old_detail.json()["status"] == "pending"
        assert old_detail.json()["history"][0]["status"] == "fail"

        samples: tuple[tuple[ProbeStatus, str], ...] = (
            ("fail", "pending"),
            ("warn", "warn"),
            ("fail", "pending"),
            ("fail", "pending"),
            ("ok", "ok"),
            ("fail", "pending"),
        )
        submitted: list[datetime] = []
        for index, (raw, effective) in enumerate(samples):
            ran_at = now - timedelta(seconds=len(samples) - index)
            submitted.append(ran_at)
            body = submission(ran_at, raw, evidence=evidence)
            result = await client.post(
                f"{WORKER_CHECKS}/{check_id}/results", headers=worker, json=body
            )
            assert result.status_code == 204

            board = await client.get(USER_CHECKS, headers=owner)
            groups = {group["name"]: group for group in board.json()["groups"]}
            expected_group = "warn" if raw == "warn" else "pending"
            assert groups["Apps"]["status"] == expected_group
            assert board.json()["status"] == ("warn" if raw == "warn" else "ok")
            assert groups["Network"]["status"] == "ok"
            items = {item["id"]: item for item in groups["Apps"]["checks"]}
            assert items[old_id]["status"] == "pending"
            assert items[check_id]["name"] == "Debounced"
            assert items[check_id]["status"] == effective
            assert items[check_id]["summary"] == body["summary"]
            assert datetime.fromisoformat(items[check_id]["last_run_at"]) == ran_at

        detail_path = f"{USER_CHECKS}/{check_id}"
        latest = (await client.get(detail_path, headers=owner, params={"limit": 2})).json()
        assert latest["status"] == "pending"
        assert latest["definition"]["failures_to_fail"] == 2
        assert latest["definition"]["expected_statuses"] == [200]
        assert [run["status"] for run in latest["history"]] == ["warn", "ok"]
        newest = latest["history"][0]
        assert newest == {
            "status": "warn",
            "probe_status": "fail",
            "summary": "Probe reported fail",
            "evidence": evidence,
            "duration_ms": 17,
            "ran_at": newest["ran_at"],
        }
        assert datetime.fromisoformat(newest["ran_at"]) == submitted[-1]

        older = (
            await client.get(
                detail_path, headers=owner, params={"before": latest["history"][-1]["ran_at"]}
            )
        ).json()
        assert [run["status"] for run in older["history"]] == ["fail", "warn", "warn", "warn"]
        assert [datetime.fromisoformat(run["ran_at"]) for run in older["history"]] == submitted[
            -3::-1
        ]
        assert older["status"] == "pending"


def test_catalog_error_names_check_with_an_inapplicable_setting(checks_file: Path) -> None:
    definition = check_definition("web-port")
    definition.update(type="tcp", target="web.example.test:443", expected_statuses=[200])
    write_catalog(checks_file, definition)

    with pytest.raises(ValueError, match=r"check 'web-port' rejects 'expected_statuses'"):
        load_definitions(checks_file)


async def test_catalog_reload_retires_checks_and_preserves_run_state(
    checks_file: Path, http_server: HttpServer, owner_login: str, worker_token: str
) -> None:
    changed_id = "catalog-edit"
    retired_id = "catalog-retire"
    changed = check_definition(changed_id)
    retired = check_definition(retired_id)
    write_catalog(checks_file, changed, retired)
    owner = owner_headers(owner_login)
    worker = worker_headers(worker_token)
    first_time = datetime.now(UTC) - timedelta(seconds=2)
    first = submission(first_time, "fail")

    async with http_server() as client:
        for check_id in (changed_id, retired_id):
            result = await client.post(
                f"{WORKER_CHECKS}/{check_id}/results", headers=worker, json=first
            )
            assert result.status_code == 204
        changed.update(
            name="Redirect readiness",
            expected_statuses=[302],
            expected_json={"path": ["checks", "jobs"], "value": "ready"},
        )
        write_catalog(checks_file, changed)
        catalog = (await client.get(WORKER_CHECKS, headers=worker)).json()
        assert [check["id"] for check in catalog] == [changed_id, retired_id]
        assert catalog[0]["expected_statuses"] == [200]

    async with http_server() as client:
        catalog = (await client.get(WORKER_CHECKS, headers=worker)).json()
        assert [check["id"] for check in catalog] == [changed_id]
        assert catalog[0]["name"] == "Redirect readiness"
        assert catalog[0]["expected_statuses"] == [302]
        assert catalog[0]["expected_json"] == {"path": ["checks", "jobs"], "value": "ready"}
        assert datetime.fromisoformat(catalog[0]["last_run_at"]) == first_time
        board = (await client.get(USER_CHECKS, headers=owner)).json()
        assert [item["id"] for item in board["groups"][0]["checks"]] == [changed_id]
        assert board["status"] == "ok"

        second = submission(datetime.now(UTC), "fail")
        for check_id, expected in ((changed_id, 204), (retired_id, 404)):
            result = await client.post(
                f"{WORKER_CHECKS}/{check_id}/results", headers=worker, json=second
            )
            assert result.status_code == expected
        changed_detail = (await client.get(f"{USER_CHECKS}/{changed_id}", headers=owner)).json()
        assert changed_detail["status"] == "pending"
        assert [run["status"] for run in changed_detail["history"]] == ["fail", "warn"]
        retired_detail = (await client.get(f"{USER_CHECKS}/{retired_id}", headers=owner)).json()
        assert [run["status"] for run in retired_detail["history"]] == ["warn"]
        assert (
            await client.get(f"{USER_CHECKS}/never-configured", headers=owner)
        ).status_code == 404

    write_catalog(checks_file)
    async with http_server() as client:
        assert (await client.get(USER_CHECKS, headers=owner)).json() == {
            "status": None,
            "groups": [],
        }
        assert (await client.get(WORKER_CHECKS, headers=worker)).json() == []


async def test_invalid_or_out_of_order_results_cannot_replace_latest_run(
    checks_file: Path, http_server: HttpServer, owner_login: str, worker_token: str
) -> None:
    check_id = "bounded-result"
    write_catalog(checks_file, check_definition(check_id))
    owner = owner_headers(owner_login)
    worker = worker_headers(worker_token)
    path = f"{WORKER_CHECKS}/{check_id}/results"
    async with http_server() as client:
        now = datetime.now(UTC)
        body = submission(now, "fail")
        assert (await client.post(path, headers=worker, json=body)).status_code == 204
        assert (await client.post(path, headers=worker, json=body)).status_code == 409
        earlier = submission(now - timedelta(seconds=1))
        assert (await client.post(path, headers=worker, json=earlier)).status_code == 409

        next_run = submission(now + timedelta(seconds=1))
        invalid = (
            {**next_run, "ran_at": (now + timedelta(minutes=1)).isoformat()},
            {**next_run, "ran_at": (now - timedelta(days=31)).isoformat()},
            {**next_run, "ran_at": now.replace(tzinfo=None).isoformat()},
            {**next_run, "ran_at": int(now.timestamp())},
            {**next_run, "duration_ms": -1},
            {**next_run, "duration_ms": True},
            {**next_run, "summary": "contains\0a NUL"},
            {**next_run, "evidence": []},
            {**next_run, "evidence": {"nested": ["contains\0a NUL"]}},
            {**next_run, "evidence": {"too_big": "x" * 4096}},
        )
        for bad in invalid:
            assert (await client.post(path, headers=worker, json=bad)).status_code == 422
        nonfinite = json.dumps({**next_run, "evidence": {"value": float("nan")}})
        assert (await client.post(path, headers=worker, content=nonfinite)).status_code == 422
        huge = {**next_run, "evidence": {"oversized": "x" * 32768}}
        assert (await client.post(path, headers=worker, json=huge)).status_code == 413

        detail = (await client.get(f"{USER_CHECKS}/{check_id}", headers=owner)).json()
        assert detail["status"] == "pending"
        assert [run["probe_status"] for run in detail["history"]] == ["fail"]
        assert datetime.fromisoformat(detail["history"][0]["ran_at"]) == now
        assert (
            await client.get(
                f"{USER_CHECKS}/{check_id}", headers=owner, params={"before": "not-a-date"}
            )
        ).status_code == 422


async def test_retention_prunes_at_startup_and_without_worker_traffic(
    checks_file: Path,
    http_server: HttpServer,
    owner_login: str,
    worker_token: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    check_id = "retention-window"
    write_catalog(checks_file, check_definition(check_id))
    owner = owner_headers(owner_login)
    worker = worker_headers(worker_token)
    recent = datetime.now(UTC) - timedelta(days=29)
    expired = recent - timedelta(days=2)
    async with http_server() as client:
        accepted = await client.post(
            f"{WORKER_CHECKS}/{check_id}/results", headers=worker, json=submission(recent)
        )
        assert accepted.status_code == 204

    engine = create_engine(Settings())
    sessions = async_sessionmaker(engine)

    async def insert_expired_result() -> None:
        async with sessions.begin() as session:
            session.add(
                CheckResult(
                    check_id=check_id,
                    ran_at=expired,
                    status="fail",
                    probe_status="fail",
                    summary="Expired result",
                    evidence={"details": "not retained"},
                    duration_ms=0,
                )
            )

    async def expired_result_exists() -> bool:
        async with sessions() as session:
            return await session.get(CheckResult, (check_id, expired)) is not None

    try:
        await insert_expired_result()
        async with http_server():
            assert not await expired_result_exists()

        monkeypatch.setattr(checks, "RETENTION_SWEEP_SECONDS", 0.05)
        async with http_server() as client:
            await insert_expired_result()
            async with asyncio.timeout(2):
                while await expired_result_exists():
                    await asyncio.sleep(0.02)
            detail = (await client.get(f"{USER_CHECKS}/{check_id}", headers=owner)).json()
            assert detail["status"] == "ok"
            assert [datetime.fromisoformat(run["ran_at"]) for run in detail["history"]] == [recent]
    finally:
        await engine.dispose()
