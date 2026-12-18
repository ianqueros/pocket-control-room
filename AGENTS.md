# Pocket

Rules for anyone changing this repository, agent or person. What the product must do and why: [do-it-yourself.md](do-it-yourself.md). The code is the reference for everything else.

- `app/`: React PWA and the Node gateway (`gateway.mjs`). Transport and routing in `core/`, reusable UI in `shared/`, views in `modules/`. Parse every API response with Zod.
- `server/`: FastAPI, async SQLAlchemy, Alembic. Use `uv`. Server code lives in `src/pocket/`: `api/` for HTTP and the CLI, `domain/` for rules and delivery, `store/` for database access.
- `worker/`: Go probe scheduler. Talks to the server only through its bearer-token worker API.
- `tasks/`: Go read-only API over a Markdown task tree. Keep file access confined.
- `agents/`: Go host service for the Agents page, Unix socket only. Never add a terminal, free keys or commands.
- `collector/`, `scripts/host/`: host-side scripts. Changes that need root on a host are one reviewed script, run by the owner.
- `scripts/dev/`: local and CI tooling. Keep Makefile targets thin; put longer workflows here.
- Deploy: only the gateway binds a port, on loopback, exposed through Tailscale Serve or Funnel. Never publish a backend, the database or the agents socket.
- `demo/`: the public demo. Every credential in it is fake; real checks, hosts and secrets never enter the repository.

## Checks

`make check` before handing over; `make ci` runs everything CI runs (`make help` lists targets). Test like production: real PostgreSQL (testcontainers), real HTTP, real task files and scripts. When a mock is the only option, write the reason beside it. Test what a user would see, not wiring.

## Work

Work from a brief. Write what changed, every check run after the last edit with its result, deviations, and anything open to `<task>-result.md` beside it. Do not commit before review; use Conventional Commits. Ask before adding a dependency outside the stacks above. A change to a requirement also updates `do-it-yourself.md`.
