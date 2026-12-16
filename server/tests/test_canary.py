from datetime import datetime, timedelta
from pathlib import Path

import httpx
import pytest

from shared.core.checks import Evidence, ProbeStatus
from tests.conftest import FakeProviders, running_http_server
from tests.test_alerts import ManualClock, long_check, messages, read_board, wait_for_messages
from tests.test_checks import (
    USER_CHECKS,
    WORKER_CHECKS,
    owner_headers,
    submission,
    worker_headers,
    write_catalog,
)

CANARY = "pocket-probe-network"
TARGET = "checkout-target"
NETWORK_DOWN = "Probe network down"
NETWORK_OK = "Probe network reachable"


def canary_definition() -> Evidence:
    return {
        **long_check(CANARY, threshold=2, duration=None),
        "interval_seconds": 30,
        "group": "Pocket",
        "name": "Probe network",
        "type": "canary",
        "target": "https://one.example.test/",
        "alternate_targets": ["https://two.example.test/"],
    }


def verdict(clock: ManualClock, status: ProbeStatus, *, age: int = 0) -> Evidence:
    return {
        "check_id": CANARY,
        "status": status,
        "summary": NETWORK_DOWN if status == "fail" else NETWORK_OK,
        "ran_at": (clock() - timedelta(seconds=age)).isoformat(),
    }


async def post_result(
    client: httpx.AsyncClient,
    token: str,
    check_id: str,
    clock: ManualClock,
    status: ProbeStatus,
    canary: Evidence | None = None,
) -> None:
    body = submission(clock(), status)
    if canary is not None:
        body["canary"] = canary
    if check_id == CANARY:
        body["summary"] = NETWORK_DOWN if status == "fail" else NETWORK_OK
    response = await client.post(
        f"{WORKER_CHECKS}/{check_id}/results", headers=worker_headers(token), json=body
    )
    assert response.status_code == 204, response.text


async def test_canary_outage_alerts_once_and_does_not_mutate_target_incidents(
    isolated_schedule: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    worker_token: str,
) -> None:
    write_catalog(checks_file, canary_definition(), long_check(TARGET, threshold=2))
    clock = ManualClock("2026-01-02T13:00:00Z")
    headers = owner_headers(owner_login)
    target_path = f"{USER_CHECKS}/{TARGET}"
    async with running_http_server(clock=clock) as client:
        await post_result(client, worker_token, CANARY, clock, "ok")
        await post_result(client, worker_token, TARGET, clock, "fail", verdict(clock, "ok"))
        clock.advance(1)
        await post_result(client, worker_token, CANARY, clock, "fail")
        await post_result(client, worker_token, TARGET, clock, "fail", verdict(clock, "fail"))
        for _ in range(9):
            clock.advance(30)
            await post_result(client, worker_token, CANARY, clock, "fail")
        clock.advance(29)
        await post_result(client, worker_token, CANARY, clock, "fail")
        pending = (await client.get(f"{USER_CHECKS}/{CANARY}", headers=headers)).json()
        assert pending["status"] == "pending"
        assert (await read_board(client, owner_login)).json()["incidents"] == []
        assert not fake_providers.requests
        clock.advance(1)
        await post_result(client, worker_token, CANARY, clock, "fail")
        await post_result(client, worker_token, TARGET, clock, "fail", verdict(clock, "fail"))
        clock.advance(120)

        opened = await wait_for_messages(fake_providers, "Opened (1)", 2)
        assert {item.channel for item in opened} == {"email", "telegram"}
        assert all(NETWORK_DOWN in item.message and TARGET not in item.message for item in opened)
        (incident,) = (await read_board(client, owner_login)).json()["incidents"]
        assert incident["check_id"] == CANARY
        board = (await client.get(USER_CHECKS, headers=headers)).json()
        target = next(
            check for group in board["groups"] for check in group["checks"] if check["id"] == TARGET
        )
        assert target["status"] == "probe-problem"
        assert NETWORK_DOWN in target["summary"]
        detail = (await client.get(target_path, headers=headers)).json()
        assert detail["status"] == "probe-problem"
        assert [run["status"] for run in detail["history"]] == [
            "probe-problem",
            "probe-problem",
            "warn",
        ]
        assert detail["history"][0]["probe_status"] == "fail"
        assert detail["incidents"] == []

        clock.advance(1)
        await post_result(client, worker_token, CANARY, clock, "ok")
        for _ in range(10):
            clock.advance(30)
            await post_result(client, worker_token, CANARY, clock, "ok")
        closed_at = clock()
        clock.advance(120)
        recovered = await wait_for_messages(fake_providers, "Recovered (1)", 2)
        assert all(NETWORK_OK in item.message and TARGET not in item.message for item in recovered)
        canary = (await client.get(f"{USER_CHECKS}/{CANARY}", headers=headers)).json()
        (saved,) = canary["incidents"]
        assert saved["id"] == incident["id"]
        assert datetime.fromisoformat(saved["closed_at"]) == closed_at
        assert len(messages(fake_providers, "Opened (1)")) == 2

        await post_result(client, worker_token, CANARY, clock, "ok")
        await post_result(client, worker_token, TARGET, clock, "fail", verdict(clock, "ok"))
        assert (await client.get(target_path, headers=headers)).json()["status"] == "pending"
        assert (await read_board(client, owner_login)).json()["incidents"] == []
        clock.advance(1)
        await post_result(client, worker_token, CANARY, clock, "ok")
        await post_result(client, worker_token, TARGET, clock, "fail", verdict(clock, "ok"))
        (target_incident,) = (await read_board(client, owner_login)).json()["incidents"]
        assert target_incident["check_id"] == TARGET
        clock.advance(120)
        all_opens = await wait_for_messages(fake_providers, "Opened (1)", 4)
        assert all(f"/checks/{TARGET}" in item.message for item in all_opens[2:])

        clock.advance(1)
        await post_result(client, worker_token, CANARY, clock, "fail")
        await post_result(client, worker_token, TARGET, clock, "fail", verdict(clock, "fail"))
        detail = (await client.get(target_path, headers=headers)).json()
        assert detail["status"] == "probe-problem"
        (saved_target,) = detail["incidents"]
        assert saved_target == target_incident
        clock.advance(1)
        await post_result(client, worker_token, TARGET, clock, "ok", verdict(clock, "fail"))
        assert (await client.get(target_path, headers=headers)).json()["status"] == "fail"
        for _ in range(10):
            clock.advance(30)
            await post_result(client, worker_token, CANARY, clock, "ok")
        await post_result(client, worker_token, TARGET, clock, "ok")
        clock.advance(120)
        all_recoveries = await wait_for_messages(fake_providers, "Recovered (1)", 4)
        assert all(f"/checks/{TARGET}" in item.message for item in all_recoveries[2:])
        assert len(messages(fake_providers, "Opened (1)")) == 4


@pytest.mark.usefixtures("fake_providers")
@pytest.mark.parametrize("has_canary", [False, True])
async def test_missing_or_expired_canary_does_not_hide_failure(
    has_canary: bool,
    isolated_schedule: None,
    checks_file: Path,
    owner_login: str,
    worker_token: str,
) -> None:
    definitions = [long_check(TARGET)]
    if has_canary:
        definitions.append(canary_definition())
    write_catalog(checks_file, *definitions)
    clock = ManualClock("2026-01-02T13:00:00Z")
    async with running_http_server(clock=clock) as client:
        age = 31 if has_canary else 0
        await post_result(
            client, worker_token, TARGET, clock, "fail", verdict(clock, "fail", age=age)
        )
        clock.advance(1)
        await post_result(
            client, worker_token, TARGET, clock, "fail", verdict(clock, "fail", age=age)
        )
        (incident,) = (await read_board(client, owner_login)).json()["incidents"]
        assert incident["check_id"] == TARGET
