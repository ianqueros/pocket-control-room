from datetime import datetime, timedelta
from pathlib import Path
from typing import Any, cast
from uuid import UUID

import httpx
from pydantic import JsonValue

from shared.core.checks import Evidence, ProbeStatus
from tests.conftest import FakeProviders, running_http_server
from tests.test_alerts import ManualClock, messages, submit, wait_for_messages
from tests.test_checks import (
    check_definition,
    owner_headers,
    submission,
    worker_headers,
    write_catalog,
)

PIN = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"
ALLOWED_SOCKET = "tcp 127.0.0.1:5432"
RULES = (
    "disk",
    "memory",
    "load",
    "ssh-external",
    "ssh-failed",
    "users",
    "sockets",
    "firewall",
    "job-failures",
    "job-daily",
)


def catalog(path: Path, prefix: str, *rules: str) -> None:
    source = f"{prefix}-collector"
    definitions: list[Evidence] = [
        {
            **check_definition(source, group="vps", interval=300),
            "type": "collector",
            "target": "ssh.example.test:22022",
            "ssh_user": "pocket-monitor",
            "ssh_host_key": PIN,
            "failures_to_fail": 1,
        }
    ]
    for rule in rules:
        definition: Evidence = {
            **check_definition(f"{prefix}-{rule}", group="vps", interval=300),
            "type": "collector-rule",
            "target": source,
            "rule": rule,
            "failures_to_fail": 1,
        }
        if rule == "sockets":
            definition["allowed_sockets"] = [ALLOWED_SOCKET]
        definitions.append(definition)
    write_catalog(path, *definitions)


def schedule(now: datetime, name: str, start: int, ago: float | None, frequency: str) -> Evidence:
    return {
        "id": name,
        "kind": "RENEW",
        "name": name,
        "frequency": frequency,
        "starts_at": (now - timedelta(hours=start)).isoformat(),
        "last_run_at": (now - timedelta(hours=ago)).isoformat() if ago is not None else None,
        "last_status": "DONE" if ago is not None else None,
    }


def report(
    clock: ManualClock,
    *,
    disk: float = 79.9,
    available: int = 1500,
    load: float = 4,
    failed_logins: int = 200,
    login_ips: tuple[str, ...] = ("100.64.0.1", "100.127.255.254", "10.0.0.1", "::ffff:10.0.1.2"),
    new_socket: bool = False,
    firewall_loaded: bool = True,
    users: Evidence | None = None,
    failures: list[JsonValue] | None = None,
    schedules: list[JsonValue] | None = None,
) -> Evidence:
    now = clock()
    return {
        "host": "collector-fixture",
        "collected_at": int(now.timestamp()),
        "duration_ms": 6,
        "disk": {"/": {"used_percent": disk}, "/var/lib/docker": {"used_percent": 91}},
        "memory": {"total_bytes": 10000, "available_bytes": available},
        "load": {"load15": load, "cpus": 2},
        "ssh": {
            "accepted": [
                {
                    "time": int(now.timestamp()),
                    "user": "operator",
                    "method": "publickey",
                    "from": ip,
                }
                for ip in login_ips
            ],
            "accepted_total": len(login_ips),
            "failed_total": failed_logins,
            "failed_top_sources": [{"from": "192.0.2.5", "count": failed_logins}],
        },
        "users": (
            users
            if users is not None
            else {
                "login_users": [{"name": "operator"}],
                "authorized_keys": {"operator": ["SHA256:old"]},
            }
        ),
        "listening": {
            "sockets": [ALLOWED_SOCKET, "tcp 0.0.0.0:9999"] if new_socket else [ALLOWED_SOCKET]
        },
        "firewall": {
            "public_ingress_loaded": firewall_loaded,
            "rule_lines": 21 if firewall_loaded else 0,
            "error": None if firewall_loaded else "table not found",
        },
        "scheduled_jobs": {
            "failed": failures or [],
            "schedules": schedules or [],
            "now": now.isoformat(),
        },
    }


async def detail(client: httpx.AsyncClient, owner: str, check: str) -> dict[str, Any]:
    response = await client.get(f"/api/checks/{check}", headers=owner_headers(owner))
    response.raise_for_status()
    return cast(dict[str, Any], response.json())


async def statuses(client: httpx.AsyncClient, owner: str, prefix: str) -> dict[str, str]:
    response = await client.get("/api/checks", headers=owner_headers(owner))
    response.raise_for_status()
    group = next(group for group in response.json()["groups"] if group["name"] == "vps")
    return {item["id"].removeprefix(f"{prefix}-"): item["status"] for item in group["checks"]}


async def test_collector_thresholds_and_stale_results(
    isolated_schedule: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    worker_token: str,
) -> None:
    catalog(checks_file, "threshold", *RULES)
    source = "threshold-collector"
    clock = ManualClock("2000-01-02T12:00:00Z")
    ok = dict.fromkeys((*RULES, "collector"), "ok")
    async with running_http_server(clock=clock) as client:
        checks = await client.get("/internal/worker/checks", headers=worker_headers(worker_token))
        assert [item["id"] for item in checks.json()] == [source]
        response = await client.post(
            "/internal/worker/checks/threshold-load/results",
            headers=worker_headers(worker_token),
            json=submission(clock()),
        )
        assert response.status_code == 404
        initial = report(clock, schedules=[schedule(clock(), "just-in-time", 40, 25.9999, "DAILY")])
        initial["extra"] = "x" * 5000  # larger than the normal probe evidence limit
        await submit(client, worker_token, source, clock, "ok", initial)
        assert await statuses(client, owner_login, "threshold") == ok
        assert (await detail(client, owner_login, source))["history"][0]["evidence"] == initial

        clock.advance(1)
        warning = report(
            clock,
            disk=80,
            available=500,
            load=4.01,
            failed_logins=201,
            login_ips=("10.0.1.4", "100.73.0.1", "10.1.0.2", "100.128.0.1", "2001:db8::5"),
            new_socket=True,
        )
        await submit(client, worker_token, source, clock, "ok", warning)
        expected = ok | dict.fromkeys(
            ("disk", "memory", "load", "ssh-failed", "ssh-external", "sockets"), "warn"
        )
        assert await statuses(client, owner_login, "threshold") == expected
        ssh = await detail(client, owner_login, "threshold-ssh-external")
        external = ssh["history"][0]["evidence"]["outside_connections"]
        assert [row["from"] for row in external] == ["10.1.0.2", "100.128.0.1", "2001:db8::5"]
        sockets = await detail(client, owner_login, "threshold-sockets")
        assert sockets["history"][0]["evidence"]["unexpected"] == ["tcp 0.0.0.0:9999"]

        clock.advance(1)
        failed = report(
            clock,
            disk=90,
            available=499,
            firewall_loaded=False,
            schedules=[
                schedule(clock(), "last-run-26h", 40, 26, "DAILY"),
                schedule(clock(), "never-ran", 27, None, "DAILY"),
                schedule(clock(), "new-schedule", 25, None, "DAILY"),
                schedule(clock(), "weekly", 60, None, "SEMANAL"),
            ],
        )
        await submit(client, worker_token, source, clock, "ok", failed)
        pending = ok | dict.fromkeys(("disk", "memory", "firewall", "job-daily"), "pending")
        assert await statuses(client, owner_login, "threshold") == pending
        clock.advance(300)
        await submit(client, worker_token, source, clock, "ok", failed)
        expected = ok | dict.fromkeys(("disk", "memory", "firewall", "job-daily"), "fail")
        assert await statuses(client, owner_login, "threshold") == expected
        for check in ("firewall", "job-daily"):
            (incident,) = (await detail(client, owner_login, f"threshold-{check}"))["incidents"]
            assert incident["severity"] == "high"
        daily = await detail(client, owner_login, "threshold-job-daily")
        assert daily["history"][0]["evidence"]["overdue"] == ["last-run-26h", "never-ran"]

        for state, evidence in cast(
            list[tuple[ProbeStatus, Evidence]],
            [
                ("fail", {"error": "SSH deadline exceeded"}),
                ("ok", {"not": "a collector report"}),
            ],
        ):
            clock.advance(1)
            await submit(client, worker_token, source, clock, state, evidence)
            assert await statuses(client, owner_login, "threshold") == (
                dict.fromkeys(RULES, "stale") | {"collector": "pending"}
            )
            disk = await detail(client, owner_login, "threshold-disk")
            assert disk["history"][0]["status"] == "stale"
            assert disk["incidents"][0]["closed_at"] is None
        load_detail = await detail(client, owner_login, "threshold-load")
        assert load_detail["incidents"] == []

        clock.advance(300)
        partial = report(clock) | {"memory": {"error": "meminfo unavailable"}}
        await submit(client, worker_token, source, clock, "ok", partial)
        assert await statuses(client, owner_login, "threshold") == expected | {
            "collector": "fail",
            "memory": "stale",
        }
        memory = await detail(client, owner_login, "threshold-memory")
        assert memory["history"][0]["evidence"] == {"error": "meminfo unavailable"}
        clock.advance(1)
        await submit(client, worker_token, source, clock, "ok", report(clock))
        clock.advance(300)
        await submit(client, worker_token, source, clock, "ok", report(clock))
        assert await statuses(client, owner_login, "threshold") == ok


async def test_accept_only_the_current_valid_baseline_and_keep_it_on_restart(
    isolated_schedule: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    worker_token: str,
) -> None:
    catalog(checks_file, "baseline", "users")
    source = "baseline-collector"
    check = "baseline-users"
    route = f"/api/checks/{check}/baseline"
    clock = ManualClock("2000-01-02T12:00:00Z")
    owner = owner_headers(owner_login)
    confirmed = owner | {"X-Pocket-Intent": "accept-baseline"}
    added_user: Evidence = {
        "login_users": [{"name": "operator"}, {"name": "reviewer"}],
        "authorized_keys": {"operator": ["SHA256:old"]},
    }
    changed = added_user | {"authorized_keys": {"operator": ["SHA256:old", "SHA256:new"]}}
    async with running_http_server(clock=clock) as client:
        await submit(client, worker_token, source, clock, "ok", report(clock))
        assert (await detail(client, owner_login, check))["baseline_candidate"] is None
        clock.advance(1)
        await submit(client, worker_token, source, clock, "ok", report(clock, users=added_user))
        first = await detail(client, owner_login, check)
        assert first["status"] == "pending"
        assert first["baseline_candidate"]["new_users"] == ["reviewer"]
        first_params = {"revision": first["baseline_candidate"]["revision"]}
        assert (await client.post(route, headers=owner, params=first_params)).status_code == 403
        assert (
            await client.post(
                route,
                headers=worker_headers(worker_token) | {"X-Pocket-Intent": "accept-baseline"},
                params=first_params,
            )
        ).status_code == 403

        clock.advance(1)
        await submit(client, worker_token, source, clock, "ok", report(clock, users=changed))
        last = await detail(client, owner_login, check)
        candidate = last["baseline_candidate"]
        assert candidate["new_users"] == ["reviewer"]
        assert candidate["new_keys"] == [{"user": "operator", "fingerprint": "SHA256:new"}]
        params = {"revision": candidate["revision"]}
        assert (await client.post(route, headers=confirmed, params=first_params)).status_code == 409
        clock.advance(1)
        await submit(client, worker_token, source, clock, "fail", {"error": "SSH unavailable"})
        assert (await detail(client, owner_login, check))["baseline_candidate"] is None
        assert (await client.post(route, headers=confirmed, params=params)).status_code == 409
        clock.advance(1)
        await submit(client, worker_token, source, clock, "ok", report(clock, users=changed))
        clock.advance(300)
        await submit(client, worker_token, source, clock, "ok", report(clock, users=changed))
        accepted = await client.post(route, headers=confirmed, params=params)
        assert accepted.status_code == 200
        assert accepted.json() == {"accepted": True}
        saved = await detail(client, owner_login, check)
        assert saved["status"] == "fail"
        assert saved["baseline_candidate"] is None
        assert saved["history"][0]["evidence"]["accepted"] is True
        clock.advance(301)
        await submit(client, worker_token, source, clock, "ok", report(clock, users=changed))
        saved = await detail(client, owner_login, check)
        assert saved["status"] == "ok"
        assert saved["incidents"][0]["closed_at"] is not None

    async with running_http_server(clock=clock) as client:
        clock.advance(1)
        await submit(client, worker_token, source, clock, "ok", report(clock, users=changed))
        assert (await detail(client, owner_login, check))["status"] == "ok"
        # Removing a key is allowed; restoring it later is itself a new key finding.
        clock.advance(1)
        await submit(client, worker_token, source, clock, "ok", report(clock, users=added_user))
        clock.advance(1)
        await submit(client, worker_token, source, clock, "ok", report(clock, users=changed))
        later = await detail(client, owner_login, check)
        assert later["baseline_candidate"]["new_users"] == []
        assert later["baseline_candidate"]["new_keys"] == candidate["new_keys"]


async def test_individual_failed_jobs_notify_once_and_do_not_recover_when_they_age_out(
    isolated_schedule: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    worker_token: str,
) -> None:
    catalog(checks_file, "jobs", "job-failures")
    source = "jobs-collector"
    check = "jobs-job-failures"
    clock = ManualClock("2000-01-02T03:00:00Z")  # During quiet hours.
    event_ids = [str(UUID(int=index)) for index in (1, 2, 3)]
    runs: list[JsonValue] = [
        {
            "id": run_id,
            "kind": f"JOB_{index}",
            "requested_at": clock().isoformat(),
            "error_message": "fixture error",
        }
        for index, run_id in enumerate(event_ids)
    ]
    async with running_http_server(clock=clock) as client:
        await submit(client, worker_token, source, clock, "ok", report(clock, failures=runs[:2]))
        result = await detail(client, owner_login, check)
        assert result["status"] == "fail"
        assert {item["event_key"] for item in result["incidents"]} == set(event_ids[:2])
        for item in result["incidents"]:
            assert item["severity"] == "high"
            assert item["first_problem"]["evidence"]["error_message"] == "fixture error"
        clock.advance(120)
        delivered = await wait_for_messages(fake_providers, "Opened (2)", 2)
        for run_id in event_ids[:2]:
            assert {item.channel for item in delivered if run_id in item.message} == {
                "email",
                "telegram",
            }

    async with running_http_server(clock=clock) as client:
        clock.advance(1)
        await submit(client, worker_token, source, clock, "ok", report(clock, failures=runs))
        clock.advance(120)
        await wait_for_messages(fake_providers, "Jobs Job Failures", 4)
        clock.advance(7 * 24 * 3600)
        await submit(client, worker_token, source, clock, "ok", report(clock))
        expired = await detail(client, owner_login, check)
        assert expired["status"] == "ok"
        assert len(expired["incidents"]) == 3
        by_event = {item["event_key"]: item["id"] for item in expired["incidents"]}
        assert all(item["closed_at"] is not None for item in expired["incidents"])
        assert not messages(fake_providers, "Recovered (")
        clock.advance(1)
        await submit(client, worker_token, source, clock, "ok", report(clock, failures=runs))
        persisted = await detail(client, owner_login, check)
        assert {item["event_key"]: item["id"] for item in persisted["incidents"]} == by_event
        assert all(item["closed_at"] is not None for item in persisted["incidents"])
        assert len(messages(fake_providers, "Jobs Job Failures")) == 4
