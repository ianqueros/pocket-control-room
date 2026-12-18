from __future__ import annotations

from dataclasses import dataclass
from datetime import timedelta
from hashlib import sha256
from ipaddress import IPv6Address, ip_address, ip_network
from typing import Annotated, Literal
from uuid import UUID

from pydantic import AwareDatetime, BaseModel, ConfigDict, Field, JsonValue, ValidationError

from pocket.domain.checks import CheckStatus, CollectorRuleDefinition, Evidence

type CollectorTime = Annotated[AwareDatetime, Field(strict=False)]
type NonNegative = Annotated[int, Field(ge=0)]

REPORT_LIMIT = 50  # pocket-collect output limit
FAILED_RUN_WINDOW = timedelta(days=7)
TRUSTED_SSH_NETWORKS = (ip_network("100.64.0.0/10"), ip_network("10.0.0.0/16"))


class Section(BaseModel):
    model_config = ConfigDict(strict=True)


class CollectorPayload(Section):
    host: str
    collected_at: NonNegative
    duration_ms: NonNegative
    disk: Evidence
    memory: Evidence
    load: Evidence
    ssh: Evidence
    users: Evidence
    listening: Evidence
    firewall: Evidence
    scheduled_jobs: Evidence


class Disk(Section):
    used_percent: Annotated[float, Field(ge=0, le=100)]


class Memory(Section):
    total_bytes: Annotated[int, Field(gt=0)]
    available_bytes: NonNegative


class Load(Section):
    load15: Annotated[float, Field(ge=0)]
    cpus: Annotated[int, Field(gt=0)]


class Login(Section):
    user: str
    time: NonNegative
    method: str
    address: str = Field(alias="from")


class SSH(Section):
    accepted: list[Login]
    accepted_total: NonNegative
    failed_total: NonNegative
    failed_top_sources: list[Evidence]


class LoginUser(Section):
    name: str


class Users(Section):
    login_users: list[LoginUser]
    authorized_keys: dict[str, list[str]]


class Sockets(Section):
    sockets: list[str]


class Firewall(Section):
    public_ingress_loaded: bool
    rule_lines: NonNegative
    error: str | None


class FailedRun(Section):
    model_config = ConfigDict(extra="allow")

    id: Annotated[UUID, Field(strict=False)]
    kind: str
    requested_at: CollectorTime
    error_message: str | None = None


class Schedule(Section):
    id: str
    kind: str
    name: str
    frequency: str | None
    starts_at: CollectorTime
    last_run_at: CollectorTime | None
    last_status: str | None


class ScheduledJobs(Section):
    failed: list[FailedRun]
    schedules: list[Schedule]
    now: CollectorTime


class KeyChange(Section):
    user: str
    fingerprint: str


class BaselineSnapshot(Section):
    users: list[str]
    keys: list[KeyChange]

    def changes_from(self, baseline: BaselineSnapshot) -> BaselineCandidate:
        known_keys = {(key.user, key.fingerprint) for key in baseline.keys}
        return BaselineCandidate(
            revision=sha256(self.model_dump_json().encode()).hexdigest(),
            new_users=sorted(set(self.users).difference(baseline.users)),
            new_keys=[key for key in self.keys if (key.user, key.fingerprint) not in known_keys],
        )


class BaselineCandidate(Section):
    revision: str
    new_users: list[str]
    new_keys: list[KeyChange]


@dataclass
class RuleResult:
    status: CheckStatus
    summary: str
    evidence: Evidence
    good_baseline: Evidence | None = None
    scheduled_jobs: ScheduledJobs | None = None


def external_login(login: Login) -> bool:
    try:
        address = ip_address(login.address)
    except ValueError:
        return True
    if isinstance(address, IPv6Address) and address.ipv4_mapped is not None:
        address = address.ipv4_mapped
    return not any(address in network for network in TRUSTED_SSH_NETWORKS)


def user_rule(raw: Evidence, baseline: Evidence | None) -> RuleResult:
    users = Users.model_validate(raw)
    snapshot = BaselineSnapshot(
        users=sorted({user.name for user in users.login_users}),
        keys=[
            KeyChange(user=user, fingerprint=key)
            for user, keys in sorted(users.authorized_keys.items())
            for key in sorted(set(keys))
        ],
    )
    snapshot_json = snapshot.model_dump(mode="json")
    evidence: Evidence = {"snapshot": snapshot_json}
    if baseline is not None:
        candidate = snapshot.changes_from(BaselineSnapshot.model_validate(baseline))
        if candidate.new_users or candidate.new_keys:
            evidence["candidate"] = candidate.model_dump(mode="json")
            return RuleResult(
                "fail",
                f"{len(candidate.new_users)} new login user(s), "
                f"{len(candidate.new_keys)} new authorized key(s)",
                evidence,
            )
    return RuleResult("ok", "No new users or authorized keys", evidence, snapshot_json)


# Each branch evaluates a different collector section and returns its own evidence.
def evaluate_rule(  # noqa: C901
    definition: CollectorRuleDefinition, payload: CollectorPayload, baseline: Evidence | None
) -> RuleResult:
    rule = definition.rule
    section: Evidence = {}
    try:
        match rule:
            case "disk":
                section = payload.disk
                root = Disk.model_validate(section.get("/"))
                used = root.used_percent
                state: Literal["ok", "warn", "fail"] = (
                    "fail" if used >= 90 else "warn" if used >= 80 else "ok"
                )
                return RuleResult(state, f"Root disk {used:.1f}% used", {"/": section["/"]})
            case "memory":
                section = payload.memory
                memory = Memory.model_validate(section)
                available = 100 * memory.available_bytes / memory.total_bytes
                state = "fail" if available < 5 else "warn" if available < 15 else "ok"
                return RuleResult(state, f"Memory {available:.1f}% available", section)
            case "load":
                section = payload.load
                load = Load.model_validate(section)
                limit = 2 * load.cpus
                state = "warn" if load.load15 > limit else "ok"
                return RuleResult(state, f"15-minute load {load.load15:g} (limit {limit})", section)
            case "ssh-external" | "ssh-failed":
                section = payload.ssh
                ssh = SSH.model_validate(section)
                if rule == "ssh-failed":
                    state = "warn" if ssh.failed_total > 200 else "ok"
                    return RuleResult(
                        state,
                        f"{ssh.failed_total} failed SSH logins in 24 h",
                        {
                            "failed_total": ssh.failed_total,
                            "top_sources": section["failed_top_sources"],
                        },
                    )
                outside: list[JsonValue] = [
                    login.model_dump(mode="json", by_alias=True)
                    for login in ssh.accepted
                    if external_login(login)
                ]
                return RuleResult(
                    "warn" if outside else "ok",
                    f"{len(outside)} external SSH login(s) in the available 24 h log",
                    {
                        "outside_connections": outside,
                        "accepted_total": ssh.accepted_total,
                        "examined": len(ssh.accepted),
                    },
                )
            case "users":
                section = payload.users
                return user_rule(section, baseline)
            case "sockets":
                section = payload.listening
                listening = Sockets.model_validate(section)
                extra: list[JsonValue] = [
                    item
                    for item in sorted(
                        set(listening.sockets) - set(definition.allowed_sockets or ())
                    )
                ]
                return RuleResult(
                    "warn" if extra else "ok",
                    f"{len(extra)} socket(s) not on the allowlist",
                    {"sockets": section["sockets"], "unexpected": extra},
                )
            case "firewall":
                section = payload.firewall
                firewall = Firewall.model_validate(section)
                loaded = firewall.public_ingress_loaded
                return RuleResult(
                    "ok" if loaded else "fail",
                    f"public_ingress is {'loaded' if loaded else 'not loaded'}",
                    section,
                )
            case "job-failures":
                section = payload.scheduled_jobs
                jobs = ScheduledJobs.model_validate(section)
                return RuleResult(
                    "fail" if jobs.failed else "ok",
                    f"{len(jobs.failed)} failed job run(s) reported in the last 7 days",
                    {"failed": section["failed"]},
                    scheduled_jobs=jobs,
                )
            case "job-daily":
                section = payload.scheduled_jobs
                jobs = ScheduledJobs.model_validate(section)
                daily = [item for item in jobs.schedules if item.frequency == "DAILY"]
                overdue: list[JsonValue] = [
                    item.id
                    for item in daily
                    if jobs.now - max(item.starts_at, item.last_run_at or item.starts_at)
                    >= timedelta(hours=26)
                ]
                return RuleResult(
                    "fail" if overdue else "ok",
                    f"{len(overdue)} of {len(daily)} active daily job schedule(s) overdue",
                    {
                        "overdue": overdue,
                        "schedules": [item.model_dump(mode="json") for item in daily],
                    },
                )
            case _:
                raise AssertionError(f"Missing collector rule: {rule}")
    except ValidationError:
        evidence = {"error": section.get("error", "Collector section is missing or invalid")}
        return RuleResult("stale", "Collector section unavailable", evidence)


def run_problem(run: FailedRun) -> tuple[str, Evidence]:
    return f"{run.kind} failed (run {run.id})", run.model_dump(mode="json")


def evidence_candidate(evidence: Evidence) -> BaselineCandidate | None:
    candidate = evidence.get("candidate")
    return BaselineCandidate.model_validate(candidate) if candidate is not None else None
