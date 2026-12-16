from __future__ import annotations

import asyncio
import logging
from datetime import datetime, timedelta

import httpx
from pydantic import ValidationError
from sqlalchemy import Select, select
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from shared.core.alerts import AlertSettings, Clock
from shared.core.checks import CHECK_DEFINITION, CheckDefinition, ResultSubmission
from shared.core.config import Settings
from shared.core.database.checks import monitor_state
from shared.core.database.groups import seal_due_groups
from shared.core.database.incidents import observe
from shared.core.database.models import Check, CheckResult
from shared.core.database.session import DATABASE_ERRORS
from shared.core.deployed_files import DriftFiles, HostManifest, Manifest, compare, fetch_manifest
from shared.core.report_schedule import parse_schedule

logger = logging.getLogger(__name__)


def active_drift_checks() -> Select[Check]:
    return select(Check).where(
        Check.retired_at.is_(None), Check.definition["drift_host"].astext.is_not(None)
    )


async def evaluate_drift(
    session: AsyncSession,
    policy: AlertSettings,
    check: Check,
    definition: CheckDefinition,
    expected: HostManifest,
    sample: DriftFiles,
    observed_at: datetime,
    now: datetime,
    *,
    manifest_refresh: bool = False,
) -> None:
    status, summary, evidence = compare(expected, sample)
    previous = check.last_run_at
    if manifest_refresh and previous is not None and previous >= observed_at:
        last = await session.get(CheckResult, (check.id, previous))
        if last is not None and (last.summary, last.evidence) == (summary, evidence):
            return
    ran_at = max(now, observed_at) if manifest_refresh else observed_at
    if previous is not None:
        ran_at = max(ran_at, previous + timedelta(microseconds=1))
    check.last_status = status
    check.last_run_at = ran_at
    session.add(
        CheckResult(
            check_id=check.id,
            ran_at=ran_at,
            status=status,
            probe_status=status,
            summary=summary,
            evidence=evidence,
            duration_ms=0,
        )
    )
    await observe(session, policy, check, definition, status, summary, evidence, now)


async def record_drift_sample(
    session: AsyncSession,
    policy: AlertSettings,
    check: Check,
    definition: CheckDefinition,
    expected: HostManifest | None,
    sample: DriftFiles,
    observed_at: datetime,
    now: datetime,
) -> None:
    if check.drift_sample_at is not None and observed_at <= check.drift_sample_at:
        return
    check.drift_sample_at = observed_at
    check.drift_sample = sample.model_dump(mode="json")
    if expected is not None:
        await evaluate_drift(session, policy, check, definition, expected, sample, observed_at, now)


async def record_collector_drift(
    session: AsyncSession,
    policy: AlertSettings,
    manifest: ManifestFeed,
    collector_id: str,
    result: ResultSubmission,
    now: datetime,
) -> None:
    try:
        sample = DriftFiles.model_validate(result.evidence.get("deployed_files"))
    except ValidationError:
        # A collector upgrade or a failed section must not affect the other collector rules.
        return
    checks = await session.scalars(
        active_drift_checks()
        .where(
            Check.definition["type"].astext == "collector-rule",
            Check.definition["target"].astext == collector_id,
        )
        .order_by(Check.id)
        .with_for_update()
    )
    for check in checks:
        definition = CHECK_DEFINITION.validate_python(check.definition)
        assert definition.drift_host is not None
        await record_drift_sample(
            session,
            policy,
            check,
            definition,
            manifest.host(definition.drift_host),
            sample,
            result.ran_at,
            now,
        )


def sample_max_age(definition: CheckDefinition) -> timedelta:
    if definition.type == "report":
        interval = parse_schedule(definition.report_schedule)
        assert isinstance(interval, timedelta)  # Drift reports require an interval schedule.
        return interval + timedelta(seconds=definition.report_grace_seconds)
    return timedelta(seconds=3 * definition.interval_seconds)


class ManifestFeed:
    def __init__(self) -> None:
        self.manifest: Manifest | None = None

    def host(self, host: str) -> HostManifest | None:
        return self.manifest.get(host) if self.manifest is not None else None

    async def run(
        self,
        client: httpx.AsyncClient,
        sessions: async_sessionmaker[AsyncSession],
        settings: Settings,
        policy: AlertSettings,
        clock: Clock,
    ) -> None:
        assert settings.drift_manifest_url is not None
        url = str(settings.drift_manifest_url)
        while True:
            try:
                fresh = await fetch_manifest(client, url, settings.owner_login)
            except (httpx.HTTPError, TimeoutError, ValidationError):
                self.manifest = None
            else:
                try:
                    if fresh != self.manifest:
                        previous = self.manifest
                        async with asyncio.timeout(10), sessions.begin() as session:
                            await monitor_state(session, lock=True)
                            await self.refresh(session, policy, fresh, clock())
                            # All sample writers take the same installation lock before reading it.
                            self.manifest = fresh
                except DATABASE_ERRORS:
                    self.manifest = previous
                    logger.exception("Could not apply the deployed files manifest")
            await asyncio.sleep(settings.drift_manifest_poll_seconds)

    async def refresh(
        self, session: AsyncSession, policy: AlertSettings, fresh: Manifest, now: datetime
    ) -> None:
        changed = [host for host, files in fresh.items() if self.host(host) != files]
        if not changed:
            return
        checks = await session.scalars(
            active_drift_checks()
            .where(
                Check.definition["drift_host"].astext.in_(changed),
                Check.drift_sample_at.is_not(None),
            )
            .order_by(Check.id)
            .with_for_update()
        )
        await seal_due_groups(session, policy, now)
        for check in checks:
            definition = CHECK_DEFINITION.validate_python(check.definition)
            assert definition.drift_host is not None and check.drift_sample_at is not None
            if now - check.drift_sample_at <= sample_max_age(definition):
                await evaluate_drift(
                    session,
                    policy,
                    check,
                    definition,
                    fresh[definition.drift_host],
                    DriftFiles.model_validate(check.drift_sample),
                    check.drift_sample_at,
                    now,
                    manifest_refresh=True,
                )
