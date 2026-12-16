# Pocket

Instructions for the coding agents that work in this repository. Humans: see [README.md](README.md) and [docs/agent-workflow.md](docs/agent-workflow.md).

- `app/`: React, Vite, strict TypeScript, Tailwind and shadcn/ui. Keep transport and routing in `core/`, reusable UI in `shared/`, and views in `modules/`. Parse API responses with Zod.
- `server/`: FastAPI, Pydantic settings, async SQLAlchemy and Alembic. Use `uv`; PostgreSQL integration tests use testcontainers.
- `worker/`: Go scheduler for HTTP, TCP, TLS, canary and SSH collector probes. It talks to the server only through its bearer-token worker API.
- `tasks/`: Go read-only API over a Markdown task tree. Preserve task parsing, confined file access and Markdown link behavior.
- `agents/`: Go host service for the Agents page (Unix socket, owner key). Never expose a terminal, free keys or commands.

Use the per-service checks and isolated Compose Playwright run in [README.md](README.md#tests). Prefer real HTTP, real task files and real PostgreSQL to mocks; when a mock is the only option, write the reason beside it. Write tests that catch bugs a user would see, not tests of wiring.

Work from a task brief. Write what changed, every check you ran with its result, deviations from the brief and anything open for review to `<task>-result.md` beside the brief. Do not commit until the review passes. Ask before adding a dependency outside the stacks named here. Changes that need root on a host are one reviewed script, run by the owner.

Deploy only via the loopback Compose binding and Tailscale Serve; see the README for credentials, rollout and security assumptions. Never commit secrets, real check targets or host names. Use Conventional Commits.
