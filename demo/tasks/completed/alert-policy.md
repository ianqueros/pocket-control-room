# Pocket: alert only on known failed states

Real brief from Pocket's history, lightly edited for publication: host names, commit IDs and private paths are removed or made generic.

An alert must mean a confirmed failed state, not one failed request. In the 36 hours before this task, Pocket opened 84 incidents and sent 87 Telegram messages and 87 emails. Most were short network blips on the workstation that runs Pocket (21:00–23:10): unrelated sites timed out at the same minutes and answered a minute later. The rule was "2 failed runs in a row", which for 60-second checks is 1 to 2 minutes. The probe-network canary (the previous task) now suppresses target incidents while the workstation network is down; keep it.

Industry practice this follows: fast retries (Datadog Synthetics), minimum duration / `for:` and `keep_firing_for` (Prometheus), soft and hard states and flap detection (Nagios), and only actionable problems go to the phone (Google SRE). Ian approved the design below.

## Change

1. **Fast retries** (worker). For `http`, `tcp`, `tls`, and the canary: when an attempt fails, retry up to 2 more times, 15 seconds apart, inside the same run. The run is `fail` only if all attempts fail. Record the number of attempts and each attempt's error in the evidence. A retry must not overlap the next scheduled run; shorten the retry delay for short intervals if needed. Collector and report checks: no retries.
2. **Minimum duration** (server). A check opens an incident only when both are true: at least 2 failed runs in a row (the current `failures_to_fail`, still configurable per check), and the check has failed continuously for the duration of its severity: `high` 3 min, `medium` 10 min, `low` 30 min. Put the durations in config (`alerts.json` or `checks.yaml` defaults, with a per-check override). Any OK run resets the timer. Apply the same rule to the canary (5 min) and to `stale`. Report checks keep their schedule rule (a failed backup report still opens at once: it is already a final state), and drift checks keep theirs.
3. **Pending state.** A failing check that has not met the rule shows as **Pending** on the board, with its own symbol, word, and color, and "failing for N min". Pending does not count as a problem in the overall status headline, but shows in the counts.
4. **Severity routing.** `low` incidents send nothing at once; they appear in the daily summary and on the board. `medium` and `high` send through the grouped messages, as today.
5. **Recovery delay.** An open incident closes only after the check is OK for 5 minutes (at least 2 OK runs). Only then is the recovery sent.
6. **Flap detection.** If a check opens 3 incidents within 60 minutes, mark it **Flapping**: send one grouped "flapping" message, then no open or recovery messages for it until it is stable (no state change) for 60 minutes. Then send one "stable again" message with its current state. Show Flapping on the board.
7. **Docs.** README section "When Pocket alerts": the rules above in plain words.

## Tests

Same rules as earlier slices: real PostgreSQL, real HTTP (local test servers and fake Telegram and Resend endpoints), settable clock, no mocks. Cover: one failed attempt then success within the run (no fail); a run that fails all attempts; high check failing 2 min (pending, no alert) then 3 min (alert); low incident (no message, in the summary); recovery needs 5 OK minutes; flapping (3 opens in an hour, one message, quiet, stable message); the canary rule; report and drift checks unchanged. Replay test: feed the stored results pattern of a 1-minute blip on a 60-second high check and assert no message.

## Limits

- Commit in the Pocket repo with Conventional Commits; push. Do not commit in the task tree.
- No sudo, no host changes.
- Ian is away for the night: do not ask him anything. Decide and record it in the result.
- At the end, redeploy and check the live board. Do not send a live test alert.

## Done when

- All suites pass, the live board shows the new states, and the README explains the rules.
- Result in `alert-policy-result.md` beside this file: what was built, test commands and results, deviations.

## Live state

- Agent: `alert-policy` (omp, `openai-codex/gpt-6.2-sol`), in its own terminal tab on the workstation.
- Done. Three commits (retries, alert policy and README, board), pushed. The orchestrator re-ran worker, tasks, server (40), Vitest (23), Playwright (17): passed. Live after deploy (00:20): no open incident, no message sent. The 10 grouped messages from 23:29 to 00:21 were under the old policy, from repeated short probe-network drops on the workstation.
