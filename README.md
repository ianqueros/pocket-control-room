# Pocket

[![CI](https://github.com/ianqueros/pocket-control-room/actions/workflows/ci.yml/badge.svg)](https://github.com/ianqueros/pocket-control-room/actions/workflows/ci.yml)

A phone-first control room for the systems I am responsible for, and for the AI coding agents that do much of my work. One machine, Docker Compose, reached over Tailscale. Built from written briefs, behind tests and review ([how](#how-its-developed)). Want your own? Start from [do-it-yourself.md](do-it-yourself.md).

<p>
  <img src="docs/screenshots/board.png" alt="Status board with an open high-severity incident, warning counts and check groups" width="260">
  &nbsp;
  <img src="docs/screenshots/agents.png" alt="Agents page with a conversation: the agent's plan, a checks table and the composer" width="260">
  &nbsp;
  <img src="docs/screenshots/task.png" alt="Task page showing the real alert-policy brief" width="260">
</p>

## The problem

I look after a handful of servers, sites and backups. For a long time, the way I found out something was broken was that I didn't. Sometimes I found out when I needed the thing. Sometimes when someone else told me, the worst case is in the middle of a live demo.

But the common case was quieter: **not knowing what I didn't know.** Did last night's backup run? Probably. Has a configuration file on a server drifted from the repository? Maybe. Is a site down right now? Probably not.

At the same time, a lot of my engineering work moved to AI coding agents running in terminal sessions on a workstation or a VPS. Away from the desk, the only way to check on them was SSH from the phone, which dropped every time the app went to the background.

Pocket is my answer to both: one place, on the device I always carry, that tells me the real state of things and lets me steer the work.

## Requirements and the decisions they inspired

| Requirement | Decision | Trade-off accepted |
| --- | --- | --- |
| An alert means a confirmed failure, not one dropped packet | Retries inside a run, minimum failure duration per severity, a probe-network canary, recovery confirmation, flap detection ([real brief](demo/tasks/completed/alert-policy.md)) | A real outage alerts minutes later, not seconds |
| Silence must not hide a dead job | Backups push signed reports with a schedule and grace period, and spool them on the host when Pocket is unreachable | Each backup host needs a small hook and a token |
| Know when deployed config drifts | Compare SHA-256 hashes on each host with a manifest built from the config repository; never send file contents as they are sensitive info | A manifest step in the config repository |
| Usable from the phone, anywhere, but private | Installable PWA; Tailscale identity on the private listener; passkeys and rotating, zone-bound sessions on the one public listener | Two listeners and two auth paths to keep correct and secure |
| Steer agents without a terminal on the phone | A narrow Agents API on a Unix socket: list, read, prompt, images, a verified `sudo` answer; no free keys, no commands ([real brief](demo/tasks/completed/agents-service.md)) | Anything outside those operations still needs a keyboard |
| Own the whole stack | One machine, Compose, PostgreSQL; no SaaS beyond Telegram and email delivery | I run the backups and upgrades |

**Why build it instead of adopting Uptime Kuma, Gatus or Healthchecks.io?** Adopting a tool means fitting my needs to what it offers. Building means fitting them to what I can solve, and coding agents keep widening that. I build the parts that are the problem itself (what counts as broken, when to wake me, what an agent may do from my phone) and adopt the commodity layers (Tailscale, PostgreSQL, Telegram). Those tools are good; Pocket is not trying to replace them for anyone else.

**Why phone-first?** The phone is the computer people accept carrying everywhere. A PWA reaches it with no app store, and works the same on a desktop.

**Not goals:** multi-user or multi-tenant use, dashboards and metrics history beyond 30 days, a remote terminal.

## How it's developed

Every change starts as a Markdown brief: why, what to change, security, how to test, limits, and "done when". Whoever implements it writes a result file beside the brief with every check run and every deviation, and the change passes `make ci` and a review before it is committed. Root changes on hosts and public exposure wait for me. Most of the code so far was written by coding agents working this loop; I write and change code myself where that is faster.

Two real briefs, lightly scrubbed, with their results: [alert policy](demo/tasks/completed/alert-policy.md) ([result](demo/tasks/completed/alert-policy-result.md)) and [agents service](demo/tasks/completed/agents-service.md) ([result](demo/tasks/completed/agents-service-result.md)). Repository rules for agents and people: [AGENTS.md](AGENTS.md).

## Where to look

- **Alert policy:** [domain policy](server/src/pocket/domain/alerts.py), [incident handling](server/src/pocket/store/incidents.py), and the replay test `test_one_minute_blip_replay_is_never_notified` in [server/tests/test_alerts.py](server/tests/test_alerts.py).
- **Retries and the network canary:** [worker/probes.go](worker/probes.go), [worker/scheduler.go](worker/scheduler.go).
- **Zones, sessions and CSP at the edge:** [app/gateway.mjs](app/gateway.mjs) and its tests.
- **Answering `sudo` safely from a phone:** [agents/sudo.go](agents/sudo.go), [agents/password.go](agents/password.go).
- **Tests that run like production:** real PostgreSQL through testcontainers, real HTTP between services, the real collector scripts; Playwright against an isolated Compose project.

## Status

Pocket is in daily use and still changing. That is the point: software is never finished, and the tool I use to run my work changes as the work does. Next on the list:

- Tasks from more than one task tree.
- Agent management: group, rename and start agents from the phone.
- Add a health check from Pocket itself.
- A CLI, so agents can use Pocket without learning the codebase.
- Read files from my repositories.

## Quick start

Requires Docker Engine 28+ and Docker Compose 2.33.1+.

```sh
git clone https://github.com/ianqueros/pocket-control-room.git && cd pocket-control-room
make demo        # or: docker compose --env-file demo/demo.env up --build
```

Open <http://localhost:8080>. The demo seeds a collector report, backup reports and a drift sample, probes `example.com` and a local target, and opens one incident on purpose after about a minute. Alerts go to a local stand-in, Telegram or email are outside its scope and have to be set up later. The Agents page talks to a stand-in with sample agents; any key unlocks it. Every credential under `demo/` is public and fake. `make demo-down` removes it.

For a new deployment, copy `checks.example.json` to `checks.json`, then start from `alerts.example.json` and `scripts/host/deploy.sh`.

## What it does

- **Checks.** A Go worker probes HTTP (status, text or JSON expectations), TCP and TLS certificates, and runs a read-only SSH collector on servers: disk, memory, load, SSH logins, new users and keys, listening sockets, firewall, scheduled jobs.
- **Backups.** Hosts push signed reports with a schedule and grace period, spooled on the host when Pocket is unreachable.
- **Alerts.** Grouped Telegram and email delivery, quiet hours, daily summary, with state and retries in PostgreSQL. The rules: [do-it-yourself.md, module 2](do-it-yourself.md#module-2-alerts-that-do-not-cry-wolf).
- **Drift.** Deployed configuration files compared with the repository manifest.
- **Tasks.** A reader for a Git-tracked Markdown task tree (`backlog/`, `doing/`, `completed/`), with Mermaid diagrams and confined image access.
- **Agents.** The coding-agent sessions on the workstation: read conversations, send prompts and images, answer a verified `sudo` prompt.

## Architecture

```mermaid
flowchart LR
  Phone["Phone / browser<br/>React PWA"] -->|Tailscale Serve or Funnel| Gateway["app gateway<br/>Node.js"]
  Gateway --> Server["server<br/>FastAPI"]
  Gateway --> Tasks["tasks<br/>Go, read-only"]
  Gateway -.Unix socket.-> Agents["agents<br/>Go host service"]
  Server --> DB[(PostgreSQL)]
  Worker["worker<br/>Go scheduler"] -->|bearer token| Server
  Worker --> Targets["HTTP / TCP / TLS targets"]
  Worker -->|SSH, one forced command| Collector["pocket-collect<br/>on each server"]
  Hosts["Backup hosts"] -->|signed reports| Gateway
  Server --> Notify["Telegram / Resend"]
  Tasks --> Tree["Markdown task tree<br/>drift manifest"]
```

Every container runs as non-root with a read-only filesystem and no capabilities. PostgreSQL sits on an internal network; only the gateway binds a port, on loopback. The Agents service runs on the host behind its own Unix socket and key; the server, worker and database never see prompts or agent output.

| Part | Stack |
| --- | --- |
| App | React 19, Vite, strict TypeScript, Tailwind CSS, shadcn/ui, Zod, installable PWA |
| Gateway | Node.js (no framework), CSP, session and zone enforcement |
| Server | Python 3.13, FastAPI, Pydantic, async SQLAlchemy, asyncpg, Alembic, uv |
| Worker, tasks, agents | Go (standard library, `x/crypto/ssh`, goldmark) |
| Data | PostgreSQL 17 |
| Tooling | ruff, mypy, pytest + testcontainers, Go test with `-race`, Oxlint, Oxfmt, Vitest, Playwright (Chromium and WebKit), Gitleaks |

## Development

Every workflow is a `make` target, and CI runs the same targets. `make help` lists them.

| Command | Does |
| --- | --- |
| `make doctor` | Checks the toolchain: Docker Compose, Go, uv, Python, Node, pnpm, Bun (versions from the project manifests) |
| `make check` | Lint, types, unit and integration tests for every service |
| `make demo-smoke` | Starts the demo from scratch, checks the board, tasks and agents, removes it |
| `make e2e` | Browser tests against an isolated Compose project (`make e2e-browsers` once first) |
| `make secrets` | Gitleaks over the working tree and history, in Docker |
| `make audit` | Scans Go, Python and app runtime dependencies for known vulnerabilities |
| `make screenshots` | Regenerates the README screenshots from a fresh demo |
| `make ci` | All of the above, in CI order |

## License

[MIT](LICENSE)
