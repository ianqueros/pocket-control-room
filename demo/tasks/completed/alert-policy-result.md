# Pocket alert policy: result

Real result from Pocket's history, lightly edited for publication: host names, commit IDs and private paths are removed or made generic.

Pocket `main` is pushed and deployed in three commits: probe retries, alert policy and README, and board. The three earlier canary commits were also pushed. The task tree was not committed.

## What changed

- HTTP, TCP, TLS, and canary runs retry up to twice. The worker records attempt counts and errors. The wait and attempt budget fit the check interval. Collector and report checks do not retry.
- Incidents need the configured failure count and duration. Default durations: high 3 min, medium 10 min, low 30 min, canary 5 min. Stale starts after three missed intervals and needs confirmed worker progress. The canary still suppresses target failure incidents during a probe-network outage.
- The board counts Pending without making it an overall problem. Pending shows how long the check has been failing. Flapping appears on the board and check detail.
- Low incidents are summary-only. Medium and high notifications still use groups. Probe incidents recover after at least two OK runs across 5 min. Three opens in 60 min mark a probe as Flapping. Its next grouped notice reports stability after 60 min without a state change.
- Failed and overdue backup reports, drift comparisons, and individual failed scheduled jobs keep their existing incident rules. README: **When Pocket alerts**.

## Checks

| Command | Result |
| --- | --- |
| Server: `uv run --locked ruff check .`, `uv run --locked ruff format --check .`, `uv run --locked mypy src alembic tests` | Passed. |
| Server: `uv run --locked pytest -q --tb=short`, then `uv run --locked pytest -q tests/test_reports.py --tb=short` | Full run: 39 passed and one report test still expected immediate worker recovery. Updated the assertion and verified the report deadline before and after recovery. All 11 report tests passed on rerun. The server code did not change between runs. |
| Worker and tasks: `go test ./...` in each service | Both passed. Worker tests use real HTTP for retry success, exhaustion, short intervals, and canary reuse. |
| Collector: `python3 -m unittest discover -s collector` | 3 passed. |
| App: `pnpm typecheck`, `pnpm lint`, `pnpm format:check`, `pnpm test` | Passed; 23 unit tests. |
| Browser: `bash app/e2e/run.sh`, then `bash app/e2e/run.sh e2e/checks.spec.ts e2e/status-policy.spec.ts` | Full run: 16 passed and the baseline test still expected immediate recovery. Updated that fixture and verified the delay. All 6 affected browser tests passed on rerun. |

The PostgreSQL tests use local HTTP providers for Telegram and Resend. They cover the one-minute blip replay, failure and stale timing, low severity in the summary, recovery, flapping and stability, canary suppression, reports, and drift. The browser tests showed both new states with nonzero counts. Screenshots are in `app/e2e/screenshots/`.

## Live check and decisions

- Ran `./scripts/deploy.sh` without `test-alert`. The health endpoint reported the server and database available. PostgreSQL is at migration `0010`. The latest live canary run recorded one attempt.
- Checked the live board in Chromium: 52 checks, with both Pending and Flapping counters visible at zero. The overall status was **Probe problem**. No live failure or test alert was induced.
- Low severity also suppresses flap and stability notices. Report and drift recovery still follows a good report or clean comparison. Flap suppression discards queued changes that are not yet in a delivery group; groups already sealed keep their existing payload and retry identity.
- No sudo or host configuration changes. To return to the previous Pocket release, use the new release to downgrade the database to `0009` before starting the old image. Do not remove the database volume.
