# Pocket

A phone-first control room for a small fleet: service checks, incidents and alerts, backup reports, configuration drift, a Markdown task reader, and a narrow remote view of AI coding agents. It runs on one machine with Docker Compose and is reached over Tailscale.

Built by AI coding agents from written briefs, behind review gates ([how](#how-it-was-built)).

<p>
  <img src="docs/screenshots/board.png" alt="Status board with an open high-severity incident, warning counts and check groups" width="300">
  &nbsp;
  <img src="docs/screenshots/task.png" alt="Task page showing an agent's result with a rendered Mermaid diagram and a checks table" width="300">
</p>

## What it does

- **Checks.** A Go worker probes HTTP (status, text or JSON expectations), TCP and TLS certificates, and runs a read-only SSH collector on servers (disk, memory, load, SSH logins, new users and keys, listening sockets, firewall, scheduled jobs). Backup jobs push signed reports with a schedule and grace period, spooled on the host when Pocket is unreachable.
- **Alerts that do not cry wolf.** Retries within a run, failure duration per severity, a probe-network canary that separates "my network is down" from "the site is down", recovery confirmation, flapping detection, quiet hours, grouped Telegram and email delivery, daily summary. State and retries live in PostgreSQL.
- **Drift.** Compares SHA-256 hashes of deployed configuration files on each host with a manifest built from the configuration repository.
- **Tasks.** Reads a Git-tracked Markdown task tree (`backlog/`, `doing/`, `completed/`), with Mermaid diagrams and confined image access.
- **Agents.** Lists the coding-agent sessions running on the workstation, reads their conversations, sends prompts and images, and answers a verified `sudo` prompt. No terminal, no free keys.
- **Access.** Tailscale identity on the private listener; passkeys (WebAuthn) and rotating, zone-bound sessions on the public one. Strict Content Security Policy; Mermaid renders in an isolated frame.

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

Every container runs as non-root with a read-only filesystem and no capabilities. PostgreSQL sits on an internal network; only the gateway binds a port, on loopback.

## Quick start

Requires Docker with Compose v2.

```sh
git clone https://github.com/ianqueros/pocket-control-room.git && cd pocket-control-room
docker compose --env-file demo/demo.env up --build
```

Open <http://localhost:8080>. The demo seeds a collector report, backup reports and a drift sample, probes `example.com` and a local target, and opens one incident on purpose after about a minute. Alerts go to a local stand-in, never to Telegram or email. Every credential under `demo/` is public and fake.

`docker compose --env-file demo/demo.env down --volumes` removes it. For a real deployment, see [docs/operations.md](docs/operations.md); start from `checks.example.yaml` and `alerts.example.json`.

## Tech stack

| Part | Stack |
| --- | --- |
| App | React 19, Vite, strict TypeScript, Tailwind CSS, shadcn/ui, Zod, installable PWA |
| Gateway | Node.js (no framework), CSP, session and zone enforcement |
| Server | Python 3.13, FastAPI, Pydantic, async SQLAlchemy, asyncpg, Alembic, uv |
| Worker, tasks, agents | Go (standard library, `x/crypto/ssh`, goldmark) |
| Data | PostgreSQL 17 |
| Tooling | ruff, mypy, pytest + testcontainers, Go test with `-race`, Oxlint, Oxfmt, Vitest, Playwright (Chromium and WebKit) |

## Tests

Tests run like production: real PostgreSQL, real HTTP between services, real task files, local HTTP stand-ins for Telegram and Resend. Playwright runs against an isolated Compose project, never the deployed stack.

```sh
(cd server && uv run --locked ruff check . && uv run --locked ruff format --check . && uv run --locked mypy src alembic tests && uv run --locked pytest -q)
(cd worker && go test ./...)
(cd tasks && go test ./...)
(cd agents && go vet ./... && go test -race -count=1 ./... && cd omp-extension && bun test)
python3 -m unittest discover -s collector
(cd app && pnpm install --frozen-lockfile && pnpm typecheck && pnpm lint && pnpm format:check && pnpm test && pnpm test:gateway)
(cd app && pnpm exec playwright install chromium webkit) && bash app/e2e/run.sh
```

## How it was built

Pocket was written by AI coding agents (OpenAI Codex and Anthropic Claude models in a terminal agent harness), not typed by hand. The human work was product direction, briefs, review and production decisions.

- **Briefs.** Each feature started as a Markdown brief in a task tree like [demo/tasks](demo/tasks/): why, what to change, security boundaries, how to test, limits, and "done when". Pocket's own Tasks page is the reader for that tree. 17 briefs, several split into slices.
- **Review gates.** The implementing agent writes a result file with every check it ran and every deviation. An orchestrating agent re-runs the suites and reviews the diff; a separate tester agent drove the UI in Chromium and WebKit and filed findings back. Each slice was reviewed and committed before the next started. Anything touching production (root changes, cutovers, public exposure) waited for the owner.
- **Rules.** [AGENTS.md](AGENTS.md) holds the repository rules every agent reads first. Details: [docs/agent-workflow.md](docs/agent-workflow.md), and the [public access design](docs/specs/public-access.md) as an example spec.

## License

[MIT](LICENSE)
