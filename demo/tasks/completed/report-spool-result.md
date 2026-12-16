# Queue backup reports: result

Reviewed and accepted.

- `scripts/pocket-report` spools to `/var/lib/pocket-report/spool/` after one failed attempt; `pocket-report-flush.timer` runs after boot and every 10 minutes.
- Replay uses the original run times, so a late report that proves the job ran on time closes the overdue incident.
- Checks: `uv run --locked pytest -q tests/test_reports.py` passed, including a systemd run with a stalled server.
