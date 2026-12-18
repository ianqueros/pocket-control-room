import asyncio
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack, asynccontextmanager
from datetime import UTC, datetime, timedelta
from pathlib import Path

import httpx
import pytest
from sqlalchemy import func, select

from pocket.config import Settings
from pocket.domain.alerts import IncidentView
from pocket.domain.checks import Evidence, ProbeStatus
from pocket.store.models import AlertChange, Incident, Installation
from pocket.store.session import create_engine
from tests.conftest import FakeProviders, ProviderRequest, running_http_server
from tests.test_checks import (
    check_definition,
    owner_headers,
    submission,
    worker_headers,
    write_catalog,
)


class ManualClock:
    def __init__(self, value: str) -> None:
        self.now = datetime.fromisoformat(value).astimezone(UTC)
        self.suspended_seconds = 0

    def __call__(self) -> datetime:
        return self.now

    def advance(self, seconds: float) -> None:
        self.now += timedelta(seconds=seconds)

    def suspend(self, seconds: int) -> None:
        self.advance(seconds)
        self.suspended_seconds += seconds


@asynccontextmanager
async def running_resume_server(
    clock: ManualClock, *, poll_seconds: float = 0.02
) -> AsyncIterator[httpx.AsyncClient]:
    # Suspending the test host would stop the test runner too. Inject only the clocks.
    async with running_http_server(
        clock=clock, poll_seconds=poll_seconds, suspension_time=lambda: clock.suspended_seconds
    ) as client:
        yield client


def long_check(
    check_id: str, severity: str = "high", *, threshold: int = 1, duration: int | None = 1
) -> Evidence:
    return {
        **check_definition(check_id, interval=172_800),
        "severity": severity,
        "failures_to_fail": threshold,
        "failure_duration_seconds": duration,
    }


async def submit(
    client: httpx.AsyncClient,
    token: str,
    check: str,
    clock: ManualClock,
    status: ProbeStatus,
    evidence: Evidence | None = None,
) -> None:
    response = await client.post(
        f"/internal/worker/checks/{check}/results",
        headers=worker_headers(token),
        json=submission(clock(), status, evidence=evidence),
    )
    assert response.status_code == 204, response.text


async def read_board(client: httpx.AsyncClient, login: str) -> httpx.Response:
    response = await client.get("/api/alerts", headers=owner_headers(login))
    response.raise_for_status()
    return response


def messages(providers: FakeProviders, fragment: str) -> list[ProviderRequest]:
    return [request for request in providers.requests if fragment in request.message]


async def wait_for_messages(
    providers: FakeProviders, fragment: str, count: int
) -> list[ProviderRequest]:
    async with asyncio.timeout(4):
        while len(result := messages(providers, fragment)) < count:
            await asyncio.sleep(0.02)
    assert len(result) == count
    return result


async def wait_for_reminder_window(clock: ManualClock, count: int) -> None:
    engine = create_engine(Settings())
    try:
        async with asyncio.timeout(8), engine.connect() as connection:
            pending = (
                select(func.count())
                .select_from(AlertChange)
                .where(
                    AlertChange.kind == "reminder",
                    AlertChange.due_at == clock() + timedelta(minutes=2),
                    AlertChange.delivery_event_id.is_(None),
                )
            )
            while await connection.scalar(pending) != count:
                await asyncio.sleep(0.02)
    finally:
        await engine.dispose()


async def wait_for_alert_poll(clock: ManualClock) -> None:
    engine = create_engine(Settings())
    try:
        async with asyncio.timeout(6), engine.connect() as connection:
            # The heartbeat and the alert changes commit together.
            heartbeat = select(Installation.server_seen_at).where(
                Installation.server_seen_at >= clock()
            )
            while await connection.scalar(heartbeat) is None:
                await asyncio.sleep(0.02)
    finally:
        await engine.dispose()


async def assert_no_open_alerts(*check_ids: str) -> None:
    engine = create_engine(Settings())
    try:
        async with engine.connect() as connection:
            queued = (
                select(AlertChange.id)
                .join(Incident)
                .where(Incident.check_id.in_(check_ids), AlertChange.kind == "open")
            )
            assert await connection.scalar(queued.limit(1)) is None
    finally:
        await engine.dispose()


DEBOUNCED_CHECK = "alert-readiness"
FAST_PROBE = "fast-probe"
SLOW_PROBE = "slow-probe"
ACTIVE_PROBE = "working-probe"
REFRESHED_PROBE = "refreshed-hourly-probe"


@pytest.fixture
def alert_clock() -> ManualClock:
    return ManualClock("2026-01-02T13:00:00Z")


@pytest.fixture
async def debounced_client(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    alert_clock: ManualClock,
) -> AsyncIterator[httpx.AsyncClient]:
    write_catalog(checks_file, long_check(DEBOUNCED_CHECK, threshold=2, duration=None))
    async with running_http_server(clock=alert_clock) as client:
        yield client


async def open_debounced_incident(
    client: httpx.AsyncClient, token: str, clock: ManualClock, evidence: Evidence | None = None
) -> None:
    await submit(client, token, DEBOUNCED_CHECK, clock, "fail")
    for _ in range(2):
        clock.advance(60)
        await submit(client, token, DEBOUNCED_CHECK, clock, "fail")
    clock.advance(60)
    await submit(client, token, DEBOUNCED_CHECK, clock, "fail", evidence)


async def test_failure_debounce_keeps_pending_probe_off_incident_board(
    debounced_client: httpx.AsyncClient,
    alert_clock: ManualClock,
    fake_providers: FakeProviders,
    owner_login: str,
    worker_token: str,
) -> None:
    client = debounced_client
    await submit(client, worker_token, DEBOUNCED_CHECK, alert_clock, "fail")
    assert (await read_board(client, owner_login)).json()["incidents"] == []
    for _ in range(2):
        alert_clock.advance(60)
        await submit(client, worker_token, DEBOUNCED_CHECK, alert_clock, "fail")
    board = await client.get("/api/checks", headers=owner_headers(owner_login))
    assert board.json()["status"] == "ok"
    detail = await client.get(f"/api/checks/{DEBOUNCED_CHECK}", headers=owner_headers(owner_login))
    assert detail.json()["status"] == "pending"
    started = datetime.fromisoformat(detail.json()["pending_since"])
    assert started == alert_clock() - timedelta(minutes=2)
    assert (await read_board(client, owner_login)).json()["incidents"] == []
    assert not fake_providers.requests


async def test_opened_probe_alert_includes_details_on_both_channels(
    debounced_client: httpx.AsyncClient,
    alert_clock: ManualClock,
    fake_providers: FakeProviders,
    worker_token: str,
) -> None:
    await open_debounced_incident(debounced_client, worker_token, alert_clock)
    alert_clock.advance(120)
    opened = await wait_for_messages(fake_providers, "Opened (1)", 2)
    assert {item.channel for item in opened} == {"email", "telegram"}
    assert all(f"/checks/{DEBOUNCED_CHECK}" in item.message for item in opened)
    assert all("Probe reported fail" in item.message for item in opened)
    assert next(item for item in opened if item.channel == "telegram").body["chat_id"] == "456"
    email = next(item for item in opened if item.channel == "email")
    assert email.authorization == "Bearer test-resend-key"
    assert email.body["to"] == ["owner@example.com"]


async def test_open_incident_reminder_waits_a_day_and_uses_a_grouping_window(
    debounced_client: httpx.AsyncClient,
    alert_clock: ManualClock,
    fake_providers: FakeProviders,
    worker_token: str,
) -> None:
    await open_debounced_incident(debounced_client, worker_token, alert_clock)
    opened_at = alert_clock()
    alert_clock.advance(120)
    await wait_for_messages(fake_providers, "Opened (1)", 2)

    alert_clock.now = opened_at + timedelta(days=1, seconds=-1)
    await wait_for_alert_poll(alert_clock)
    assert not messages(fake_providers, "Still open (1)")
    alert_clock.advance(1)
    await wait_for_reminder_window(alert_clock, 1)
    assert not messages(fake_providers, "Still open (1)")
    alert_clock.advance(120)
    await wait_for_messages(fake_providers, "Still open (1)", 2)
    alert_clock.advance(120)
    await wait_for_alert_poll(alert_clock)
    assert len(messages(fake_providers, "Still open (1)")) == 2


async def test_recovered_incident_preserves_failure_evidence_and_requires_stable_success(
    debounced_client: httpx.AsyncClient,
    alert_clock: ManualClock,
    fake_providers: FakeProviders,
    owner_login: str,
    worker_token: str,
) -> None:
    client, clock = debounced_client, alert_clock
    first: Evidence = {"http_status": 503}
    await open_debounced_incident(client, worker_token, clock, first)
    opened_at = clock()
    clock.advance(120)
    await wait_for_messages(fake_providers, "Opened (1)", 2)
    clock.advance(1)
    last: Evidence = {"http_status": 504}
    await submit(client, worker_token, DEBOUNCED_CHECK, clock, "fail", last)
    clock.advance(1)
    await submit(client, worker_token, DEBOUNCED_CHECK, clock, "warn")
    (incident,) = (await read_board(client, owner_login)).json()["incidents"]
    assert incident["closed_at"] is None
    assert datetime.fromisoformat(incident["opened_at"]) == opened_at
    assert incident["first_problem"]["evidence"] == first
    assert incident["last_problem"]["evidence"] == last

    clock.now = opened_at + timedelta(days=1, seconds=182)
    await submit(client, worker_token, DEBOUNCED_CHECK, clock, "ok")
    clock.advance(299)
    await submit(client, worker_token, DEBOUNCED_CHECK, clock, "ok")
    assert not messages(fake_providers, "Recovered (")
    assert len((await read_board(client, owner_login)).json()["incidents"]) == 1
    clock.advance(1)
    await submit(client, worker_token, DEBOUNCED_CHECK, clock, "ok")
    closed_at = clock()
    clock.advance(120)
    recovered = await wait_for_messages(fake_providers, "Recovered (1)", 2)
    assert all("OK after 1d 8m): Probe reported ok" in item.message for item in recovered)
    assert (await read_board(client, owner_login)).json()["incidents"] == []
    detail = await client.get(f"/api/checks/{DEBOUNCED_CHECK}", headers=owner_headers(owner_login))
    (saved,) = detail.json()["incidents"]
    assert saved["id"] == incident["id"]
    assert saved["last_problem"]["evidence"] == last
    assert datetime.fromisoformat(saved["closed_at"]) == closed_at
    assert len(messages(fake_providers, "Opened (1)")) == 2


async def test_worker_silence_and_individual_stale_grace(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    worker_token: str,
) -> None:
    write_catalog(
        checks_file,
        check_definition("missing-runs", interval=30),
        check_definition("never-ran", interval=30),
    )
    clock = ManualClock("2026-01-02T13:00:00Z")
    async with running_http_server(clock=clock) as client:
        await submit(client, worker_token, "missing-runs", clock, "ok")
        clock.advance(30)
        await submit(client, worker_token, "missing-runs", clock, "ok")
        last_received = clock()
        clock.advance(61)
        await asyncio.sleep(0.12)
        assert (await read_board(client, owner_login)).json()["incidents"] == []
        clock.advance(239)
        incident = await wait_for_incident(client, owner_login)
        assert (incident.check_id, incident.severity) == ("pocket-worker", "high")
        assert incident.opened_at == last_received + timedelta(minutes=5)
        assert incident.first_problem.evidence == {"last_received_at": last_received.isoformat()}
        clock.advance(120)
        await wait_for_messages(fake_providers, "Worker not reporting", 2)
        resumed = clock()
        await submit(client, worker_token, "missing-runs", clock, "ok")
        assert (await read_board(client, owner_login)).json()["incidents"][0]["check_id"] == (
            "pocket-worker"
        )
        for _ in range(4):
            clock.advance(60)
            await submit(client, worker_token, "missing-runs", clock, "ok")
        pending = await client.get("/api/checks/never-ran", headers=owner_headers(owner_login))
        assert pending.json()["status"] == "pending"
        assert datetime.fromisoformat(pending.json()["pending_since"]) == resumed + timedelta(
            seconds=90
        )
        clock.advance(30)
        await submit(client, worker_token, "missing-runs", clock, "ok")
        await wait_for_incident(client, owner_login, "never-ran")
        clock.advance(30)
        await submit(client, worker_token, "missing-runs", clock, "ok")
        assert await incident_ids(client, owner_login) == {"never-ran"}
        clock.advance(120)
        await wait_for_messages(fake_providers, "Worker is reporting", 2)


@pytest.fixture
async def resumed_probes(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    worker_token: str,
    alert_clock: ManualClock,
    gap: str,
) -> AsyncIterator[httpx.AsyncClient]:
    write_catalog(
        checks_file,
        check_definition(FAST_PROBE, interval=60),
        check_definition(SLOW_PROBE, interval=3600),
        check_definition(ACTIVE_PROBE, interval=60),
        check_definition(REFRESHED_PROBE, interval=3600),
    )
    clock = alert_clock
    async with AsyncExitStack() as stack:
        client = await stack.enter_async_context(running_resume_server(clock))
        for check in (FAST_PROBE, SLOW_PROBE, ACTIVE_PROBE, REFRESHED_PROBE):
            await submit(client, worker_token, check, clock, "ok")

        gap_seconds = 8 * 3600
        if gap == "reboot":
            await stack.aclose()
            clock.advance(gap_seconds)
            client = await stack.enter_async_context(running_resume_server(clock))
        elif gap == "suspend":
            clock.suspend(gap_seconds)
            await wait_for_alert_poll(clock)
        else:
            clock.advance(300)
            worker = await wait_for_incident(client, owner_login, "pocket-worker")
            assert worker.first_problem.summary == "Worker not reporting"
            assert worker.opened_at == clock()
            clock.advance(gap_seconds - 300)
            await wait_for_alert_poll(clock)
        yield client


@pytest.mark.parametrize("gap", ["reboot", "suspend", "worker"])
async def test_fast_probe_stales_on_its_own_deadline_after_gap(
    resumed_probes: httpx.AsyncClient,
    alert_clock: ManualClock,
    owner_login: str,
    worker_token: str,
    gap: str,
) -> None:
    client, clock = resumed_probes, alert_clock
    resumed = clock()
    if gap == "worker":
        await assert_no_open_alerts(FAST_PROBE, SLOW_PROBE)
        await submit(client, worker_token, ACTIVE_PROBE, clock, "ok")
    clock.advance(179)
    if gap == "worker":
        await submit(client, worker_token, ACTIVE_PROBE, clock, "ok")
    await wait_for_alert_poll(clock)

    if gap == "worker":
        assert await incident_ids(client, owner_login) == {"pocket-worker"}
        await assert_no_open_alerts(FAST_PROBE, SLOW_PROBE)
    else:
        # The first result at the deadline must not reset a known reboot/suspend grace.
        assert (await read_board(client, owner_login)).json()["incidents"] == []
        for check in (FAST_PROBE, SLOW_PROBE):
            detail = await client.get(f"/api/checks/{check}", headers=owner_headers(owner_login))
            assert detail.json()["status"] == "ok"
        await assert_no_open_alerts(FAST_PROBE, SLOW_PROBE, "pocket-worker")
    clock.advance(1)
    await submit(client, worker_token, ACTIVE_PROBE, clock, "ok")
    detail = await client.get(f"/api/checks/{FAST_PROBE}", headers=owner_headers(owner_login))
    assert detail.json()["status"] == "pending"
    for _ in range(3):
        clock.advance(60)
        await submit(client, worker_token, ACTIVE_PROBE, clock, "ok")
    incident = await wait_for_incident(client, owner_login, FAST_PROBE)
    assert incident.first_problem.status == "stale"
    assert incident.opened_at == resumed + timedelta(seconds=360)
    await assert_no_open_alerts(SLOW_PROBE, ACTIVE_PROBE, REFRESHED_PROBE)


@pytest.mark.parametrize("gap", ["reboot", "suspend", "worker"])
async def test_hourly_probe_has_its_own_grace_after_gap(
    resumed_probes: httpx.AsyncClient,
    alert_clock: ManualClock,
    owner_login: str,
    worker_token: str,
    gap: str,
) -> None:
    client, clock = resumed_probes, alert_clock
    deadline = clock() + timedelta(hours=3)
    if gap == "worker":
        await submit(client, worker_token, ACTIVE_PROBE, clock, "ok")
    clock.advance(179)
    if gap == "worker":
        await submit(client, worker_token, ACTIVE_PROBE, clock, "ok")
    await wait_for_alert_poll(clock)
    clock.advance(1)
    await submit(client, worker_token, ACTIVE_PROBE, clock, "ok")
    for _ in range(3):
        clock.advance(60)
        await submit(client, worker_token, ACTIVE_PROBE, clock, "ok")
    await submit(client, worker_token, REFRESHED_PROBE, clock, "ok")
    await assert_no_open_alerts(SLOW_PROBE, ACTIVE_PROBE, REFRESHED_PROBE)

    # Keep the worker healthy until just before the hourly check's own deadline.
    while (deadline - clock()).total_seconds() > 179:
        clock.advance(179)
        await submit(client, worker_token, ACTIVE_PROBE, clock, "ok")
    clock.now = deadline - timedelta(seconds=1)
    await submit(client, worker_token, ACTIVE_PROBE, clock, "ok")
    await wait_for_alert_poll(clock)
    assert await incident_ids(client, owner_login) - {FAST_PROBE} == set()
    await assert_no_open_alerts(SLOW_PROBE, ACTIVE_PROBE)
    clock.advance(1)
    await submit(client, worker_token, ACTIVE_PROBE, clock, "ok")
    detail = await client.get(f"/api/checks/{SLOW_PROBE}", headers=owner_headers(owner_login))
    assert detail.json()["status"] == "pending"
    clock.advance(179)
    await submit(client, worker_token, ACTIVE_PROBE, clock, "ok")
    clock.advance(1)
    await submit(client, worker_token, ACTIVE_PROBE, clock, "ok")
    stale = await wait_for_incident(client, owner_login, SLOW_PROBE)
    assert stale.first_problem.status == "stale"
    assert stale.opened_at == deadline + timedelta(seconds=180)
    await assert_no_open_alerts(ACTIVE_PROBE, REFRESHED_PROBE)


async def test_probe_stales_after_three_intervals_of_normal_worker_progress(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    worker_token: str,
) -> None:
    missing, active = "missing-probe", "working-probe"
    write_catalog(checks_file, check_definition(missing), check_definition(active))
    clock = ManualClock("2026-01-02T13:00:00Z")
    async with running_http_server(clock=clock) as client:
        await submit(client, worker_token, active, clock, "ok")
        clock.advance(60)
        await submit(client, worker_token, missing, clock, "ok")
        last_run_at = clock()
        for seconds in (60, 60, 59):
            clock.advance(seconds)
            await submit(client, worker_token, active, clock, "ok")
        await wait_for_alert_poll(clock)
        assert (await read_board(client, owner_login)).json()["incidents"] == []
        await assert_no_open_alerts(missing, active)
        clock.advance(1)
        await submit(client, worker_token, active, clock, "ok")
        detail = await client.get(f"/api/checks/{missing}", headers=owner_headers(owner_login))
        assert detail.json()["status"] == "pending"
        for delta in (60, 60, 59):
            clock.advance(delta)
            await submit(client, worker_token, active, clock, "ok")
        assert await incident_ids(client, owner_login) == set()
        clock.advance(1)
        await submit(client, worker_token, active, clock, "ok")
        incident = await wait_for_incident(client, owner_login)
        assert (incident.check_id, incident.first_problem.status) == (missing, "stale")
        assert incident.opened_at == last_run_at + timedelta(seconds=360)


async def incident_ids(client: httpx.AsyncClient, login: str) -> set[str]:
    body = (await read_board(client, login)).json()
    return {incident["check_id"] for incident in body["incidents"]}


async def wait_for_incident(
    client: httpx.AsyncClient, login: str, check_id: str | None = None
) -> IncidentView:
    async with asyncio.timeout(6):
        while True:
            for incident in (await read_board(client, login)).json()["incidents"]:
                if check_id is None or incident["check_id"] == check_id:
                    return IncidentView.model_validate(incident)
            await asyncio.sleep(0.02)


async def test_server_restart_resets_stale_and_reports_downtime_in_summary(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    worker_token: str,
) -> None:
    write_catalog(checks_file, check_definition("short-run", interval=30))
    clock = ManualClock("2026-01-02T10:00:00Z")
    async with running_http_server(clock=clock) as client:
        await submit(client, worker_token, "short-run", clock, "ok")
    clock.advance(600)
    async with running_http_server(clock=clock) as client:
        await asyncio.sleep(0.12)
        assert not fake_providers.requests
        assert (await read_board(client, owner_login)).json()["incidents"] == []
        detail = await client.get("/api/checks/short-run", headers=owner_headers(owner_login))
        assert detail.json()["status"] == "ok"
        clock.advance(299)
        await submit(client, worker_token, "short-run", clock, "ok")
        assert (await read_board(client, owner_login)).json()["incidents"] == []
        clock.now = datetime.fromisoformat("2026-01-02T11:00:00Z")
        sent = await wait_for_messages(fake_providers, "Pocket daily status", 2)
        email = next(item.message for item in sent if item.channel == "email")
        assert "Pocket was not running from 2026-01-02 07:00 -03 to 2026-01-02 07:10 -03" in email


URGENT = "urgent-service"
BRIEF = "brief-problem"
OVERNIGHT = "overnight-problem"
CERTIFICATE = "certificate"
DEFERRED = "deferred-recovery"


@pytest.fixture
def quiet_clock() -> ManualClock:
    return ManualClock("2026-01-03T00:50:00Z")


@pytest.fixture
async def quiet_client(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    quiet_clock: ManualClock,
) -> AsyncIterator[httpx.AsyncClient]:
    write_catalog(
        checks_file,
        long_check(URGENT),
        long_check(BRIEF, "low", duration=None),
        long_check(OVERNIGHT, "medium", duration=None),
        long_check(CERTIFICATE),
        long_check(DEFERRED, "medium"),
    )
    async with running_http_server(clock=quiet_clock) as client:
        yield client


@pytest.fixture
async def quiet_failures(
    quiet_client: httpx.AsyncClient,
    quiet_clock: ManualClock,
    fake_providers: FakeProviders,
    worker_token: str,
) -> None:
    clock = quiet_clock
    await submit(quiet_client, worker_token, DEFERRED, clock, "fail")
    clock.advance(1)
    await submit(quiet_client, worker_token, DEFERRED, clock, "fail")
    clock.advance(120)
    await wait_for_messages(fake_providers, "Deferred Recovery (Failed)", 2)
    clock.now = datetime.fromisoformat("2026-01-03T01:00:00Z")  # 22:00 in Sao Paulo.
    for check in (URGENT, BRIEF, OVERNIGHT):
        await submit(quiet_client, worker_token, check, clock, "fail")
    clock.advance(1)
    await submit(quiet_client, worker_token, URGENT, clock, "fail")


async def recover_quiet_failures(
    client: httpx.AsyncClient, clock: ManualClock, providers: FakeProviders, token: str
) -> None:
    clock.advance(120)
    await wait_for_messages(providers, "Urgent Service (Failed)", 2)
    for delay in (0, 300):
        clock.advance(delay)
        for check in (URGENT, DEFERRED):
            await submit(client, token, check, clock, "ok")
    clock.advance(120)
    await wait_for_messages(providers, "Urgent Service (OK", 2)


async def test_quiet_hours_page_for_high_severity_and_defer_medium_recovery(
    quiet_client: httpx.AsyncClient,
    quiet_clock: ManualClock,
    quiet_failures: None,
    fake_providers: FakeProviders,
    owner_login: str,
    worker_token: str,
) -> None:
    client, clock = quiet_client, quiet_clock
    assert await incident_ids(client, owner_login) == {URGENT, DEFERRED}
    await recover_quiet_failures(client, clock, fake_providers, worker_token)
    clock.now = datetime.fromisoformat("2026-01-03T01:10:00Z")
    await submit(client, worker_token, OVERNIGHT, clock, "fail")
    clock.now = datetime.fromisoformat("2026-01-03T01:30:00Z")
    await submit(client, worker_token, BRIEF, clock, "fail")
    clock.now = datetime.fromisoformat("2026-01-03T09:59:59Z")
    await wait_for_alert_poll(clock)
    assert not messages(fake_providers, "Overnight Problem")
    assert not messages(fake_providers, "Deferred Recovery (OK")
    clock.advance(1)  # 07:00.
    morning = await wait_for_messages(fake_providers, "Overnight Problem", 2)
    assert all("Opened (1)" in item.message for item in morning)
    assert all("Deferred Recovery (OK" in item.message for item in morning)
    assert not messages(fake_providers, "Brief Problem")


async def test_failures_during_quiet_hours_debounce_by_severity(
    quiet_client: httpx.AsyncClient,
    quiet_clock: ManualClock,
    quiet_failures: None,
    fake_providers: FakeProviders,
    owner_login: str,
    worker_token: str,
) -> None:
    client, clock = quiet_client, quiet_clock
    await recover_quiet_failures(client, clock, fake_providers, worker_token)
    clock.now = datetime.fromisoformat("2026-01-03T01:09:59Z")
    await submit(client, worker_token, OVERNIGHT, clock, "fail")
    assert await incident_ids(client, owner_login) == set()
    clock.advance(1)
    await submit(client, worker_token, OVERNIGHT, clock, "fail")
    clock.now = datetime.fromisoformat("2026-01-03T01:29:59Z")
    await submit(client, worker_token, BRIEF, clock, "fail")
    assert await incident_ids(client, owner_login) == {OVERNIGHT}
    clock.advance(1)
    await submit(client, worker_token, BRIEF, clock, "fail")
    assert await incident_ids(client, owner_login) == {BRIEF, OVERNIGHT}


async def test_daily_summary_covers_incidents_and_warnings_and_is_not_repeated_after_restart(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    worker_token: str,
    quiet_clock: ManualClock,
) -> None:
    clock = quiet_clock
    write_catalog(
        checks_file,
        long_check(URGENT),
        long_check(BRIEF, "low", duration=None),
        long_check(OVERNIGHT, "medium", duration=None),
        long_check(CERTIFICATE),
    )
    async with running_http_server(clock=clock) as client:
        for check in (URGENT, BRIEF, OVERNIGHT):
            await submit(client, worker_token, check, clock, "fail")
        clock.advance(1)
        await submit(client, worker_token, URGENT, clock, "fail")
        clock.advance(120)
        await wait_for_messages(fake_providers, "Urgent Service (Failed)", 2)
        for delay in (0, 300):
            clock.advance(delay)
            await submit(client, worker_token, URGENT, clock, "ok")
        clock.now = datetime.fromisoformat("2026-01-03T01:20:00Z")
        for check in (BRIEF, OVERNIGHT):
            await submit(client, worker_token, check, clock, "fail")
        clock.now = datetime.fromisoformat("2026-01-03T10:59:59Z")
        await submit(client, worker_token, CERTIFICATE, clock, "warn")
        await wait_for_alert_poll(clock)
        assert not messages(fake_providers, "Pocket daily status")
        clock.advance(1)  # 08:00.
        sent = await wait_for_messages(fake_providers, "Pocket daily status: Failed", 2)
        assert (
            next(item for item in sent if item.channel == "telegram").message
            == "Pocket daily status: Failed"
        )
        email = next(item for item in sent if item.channel == "email").message
        assert "Overnight Problem: Failed (open" in email
        assert "Recovered in the last 24 hours" in email
        assert "Brief Problem: Failed (open" in email
        assert "Urgent Service: Failed (recovered" in email
        assert "Warnings\n- Certificate: Probe reported warn" in email
        assert "/checks/certificate" in email
    async with running_http_server(clock=clock):
        clock.advance(3600)
        await wait_for_alert_poll(clock)
    assert len(messages(fake_providers, "Pocket daily status")) == 2


async def test_upstream_error_retries_with_backoff_after_restart(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    worker_token: str,
) -> None:
    write_catalog(checks_file, long_check("queue-restart"))
    clock = ManualClock("2026-01-02T13:00:00Z")
    fake_providers.email_status_codes.extend((503, 429, 500, 502))
    async with running_http_server(clock=clock) as client:
        await submit(client, worker_token, "queue-restart", clock, "fail")
        clock.advance(1)
        await submit(client, worker_token, "queue-restart", clock, "fail")
        clock.advance(120)
        await wait_for_messages(fake_providers, "Opened (1)", 2)
        await wait_for_email_error(client, owner_login, 503)
        await submit(client, worker_token, "queue-restart", clock, "ok")
        clock.advance(30)
        await wait_for_email_error(client, owner_login, 429)
        clock.advance(60)
        await wait_for_email_error(client, owner_login, 500)
        clock.advance(120)
        await wait_for_email_error(client, owner_login, 502)
        clock.advance(90)
        await submit(client, worker_token, "queue-restart", clock, "ok")
        clock.advance(120)
        recovery = await wait_for_messages(fake_providers, "Recovered (1)", 1)
        assert recovery[0].channel == "telegram"
    async with running_http_server(clock=clock) as client:
        clock.advance(29)
        await asyncio.sleep(0.12)
        assert len(messages(fake_providers, "Opened (1)")) == 5
        assert len(messages(fake_providers, "Recovered (1)")) == 1
        clock.advance(1)
        opened = await wait_for_messages(fake_providers, "Opened (1)", 6)
        await wait_for_messages(fake_providers, "Recovered (1)", 2)
        email_opens = [item for item in opened if item.channel == "email"]
        assert len(email_opens) == 5
        assert email_opens[0].idempotency_key
        assert all(item.body == email_opens[0].body for item in email_opens)
        assert len({item.idempotency_key for item in email_opens}) == 1
        async with asyncio.timeout(6):
            while True:
                channels = (await read_board(client, owner_login)).json()["channels"]
                email = next(row for row in channels if row["channel"] == "email")
                sent = email["last_grouped_at"]
                if sent is not None and datetime.fromisoformat(sent) == clock():
                    break
                await asyncio.sleep(0.02)
        assert [
            item.message.splitlines()[2]
            for item in fake_providers.requests
            if item.channel == "email" and "Queue Restart" in item.message
        ] == ["Opened (1)"] * 5 + ["Recovered (1)"]
        assert email["last_error"] == "Provider returned HTTP 502"


async def wait_for_email_error(client: httpx.AsyncClient, login: str, code: int) -> None:
    async with asyncio.timeout(6):
        while True:
            channels = (await read_board(client, login)).json()["channels"]
            email = next(row for row in channels if row["channel"] == "email")
            if email["last_error"] == f"Provider returned HTTP {code}":
                return
            await asyncio.sleep(0.02)


@pytest.mark.parametrize("count", [10, 21])
async def test_one_group_survives_restart_and_caps_telegram_length(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    worker_token: str,
    count: int,
) -> None:
    checks = [f"group-member-{index:02}" for index in range(count)]
    write_catalog(checks_file, *(long_check(check) for check in checks))
    clock = ManualClock("2026-01-02T13:00:00Z")
    async with running_http_server(clock=clock) as client:
        for check in checks:
            await submit(client, worker_token, check, clock, "fail")
        clock.advance(1)
        for check in checks:
            await submit(client, worker_token, check, clock, "fail")
        clock.advance(60)
        assert not fake_providers.requests

    async with running_http_server(clock=clock) as client:
        clock.advance(59)
        await asyncio.sleep(0.12)
        assert not fake_providers.requests
        clock.advance(1)
        delivered = await wait_for_messages(fake_providers, f"Opened ({count})", 2)
        assert {item.channel for item in delivered} == {"email", "telegram"}
        telegram = next(item.message for item in delivered if item.channel == "telegram")
        email = next(item.message for item in delivered if item.channel == "email")
        assert all(f"/checks/{check}" in email for check in checks)
        assert telegram.splitlines()[-1] == "https://pocket.example.com:8443/"
        assert len(telegram.splitlines()) <= 20
        if count == 10:
            assert telegram.count("Group Member") == 10
            clock.advance(86_280)
            await wait_for_reminder_window(clock, 10)
            assert not messages(fake_providers, "Still open (10)")
            clock.advance(120)
            reminded = await wait_for_messages(fake_providers, "Still open (10)", 2)
            assert all(item.message.count("Group Member") == 10 for item in reminded)
        else:
            assert "Opened (21): 21 high" in telegram
            assert "Group Member" not in telegram
        async with asyncio.timeout(6):
            while not all(
                row["last_grouped_at"]
                for row in (await read_board(client, owner_login)).json()["channels"]
            ):
                await asyncio.sleep(0.02)

    async with running_http_server(clock=clock):
        clock.advance(120)
        await asyncio.sleep(0.12)
    assert len(messages(fake_providers, f"Opened ({count})")) == 2
    if count == 10:
        assert len(messages(fake_providers, "Still open (10)")) == 2


async def test_one_minute_blip_replay_is_never_notified(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    worker_token: str,
) -> None:
    check = "brief-high-check"
    write_catalog(checks_file, check_definition(check))
    clock = ManualClock("2026-01-02T13:00:00Z")
    async with running_http_server(clock=clock) as client:
        for status in ("ok", "fail", "ok", "ok", "ok", "ok"):
            await submit(client, worker_token, check, clock, status)
            clock.advance(60)
        await wait_for_alert_poll(clock)
        assert await incident_ids(client, owner_login) == set()
        assert not fake_providers.requests


async def test_flapping_suppresses_opens_and_recoveries_until_stable(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
    worker_token: str,
) -> None:
    check = "unstable-http"
    write_catalog(checks_file, check_definition(check, interval=900))
    clock = ManualClock("2026-01-02T13:00:00Z")
    route = f"/api/checks/{check}"
    headers = owner_headers(owner_login)
    async with running_http_server(clock=clock) as client:

        async def run(status: ProbeStatus, seconds: int = 0) -> None:
            clock.advance(seconds)
            await submit(client, worker_token, check, clock, status)

        for cycle in (1, 2, 3):
            await run("fail")
            await run("fail", 180)
            clock.advance(120)
            if cycle == 3:
                break
            await wait_for_messages(fake_providers, "Opened (1)", 2 * cycle)
            await run("ok")
            await run("ok", 300)
            clock.advance(120)
            await wait_for_messages(fake_providers, "Recovered (1)", 2 * cycle)

        notices = await wait_for_messages(fake_providers, "Flapping (1)", 2)
        assert all(
            "Unstable Http (Failed): 3 incidents in 60 min" in row.message for row in notices
        )
        assert (await client.get(route, headers=headers)).json()["status"] == "flapping"
        assert (await client.get("/api/checks", headers=headers)).json()["status"] == "flapping"

        await run("ok")
        await run("ok", 300)
        assert await incident_ids(client, owner_login) == set()
        await run("fail", 120)
        await run("fail", 180)
        assert await incident_ids(client, owner_login) == {check}
        await run("fail", 1620)
        await run("fail", 1799)
        assert (await client.get(route, headers=headers)).json()["status"] == "flapping"
        await run("fail", 1)
        assert (await client.get(route, headers=headers)).json()["status"] == "fail"
        clock.advance(120)
        stable = await wait_for_messages(fake_providers, "Stable again (1)", 2)
        assert all(
            "Unstable Http (Failed): State unchanged for 60 min" in row.message for row in stable
        )
        assert len(messages(fake_providers, "Opened (1)")) == 4
        assert len(messages(fake_providers, "Recovered (1)")) == 4
        assert len(messages(fake_providers, "Flapping (1)")) == 2


async def test_test_alert_requires_owner_and_intent_and_reports_each_channel(
    isolated_db: None,
    checks_file: Path,
    fake_providers: FakeProviders,
    owner_login: str,
) -> None:
    clock = ManualClock("2026-01-03T04:00:00Z")  # Quiet hours do not block an explicit test.
    url = "/api/alerts/test"
    headers = {**owner_headers(owner_login), "X-Pocket-Intent": "test-alert"}
    async with running_http_server(clock=clock) as client:
        assert (await client.post(url, headers=owner_headers(owner_login))).status_code == 403
        assert (
            await client.post(url, headers={"X-Pocket-Intent": "test-alert"})
        ).status_code == 403
        accepted = await client.post(url, headers=headers)
        assert accepted.status_code == 202
        await wait_for_messages(fake_providers, "Pocket test alert", 2)
        async with asyncio.timeout(4):
            while True:
                response = await client.get(f"{url}/{accepted.json()['event_id']}", headers=headers)
                response.raise_for_status()
                results = response.json()
                if all(row["sent_at"] for row in results):
                    break
                await asyncio.sleep(0.02)
        assert {row["channel"] for row in results} == {"email", "telegram"}
        assert all(row["last_error"] is None for row in results)
    assert len(messages(fake_providers, "Pocket test alert")) == 2
