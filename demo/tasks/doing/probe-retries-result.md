# Retry failed probes: result

## What changed

- The worker retries HTTP, TCP, TLS and canary attempts up to twice, 15 seconds apart, or less when the interval is short.
- Each run stores `attempts` and the errors of failed attempts.

```mermaid
flowchart LR
  Attempt --> OK{OK?}
  OK -- yes --> Record
  OK -- no --> Left{Attempts left?}
  Left -- yes --> Wait --> Attempt
  Left -- no --> Record
```

## Checks

| Command | Result |
| --- | --- |
| `cd worker && go test ./...` | Passed |
| `cd server && uv run --locked pytest -q` | Passed |
| `bash app/e2e/run.sh e2e/checks.spec.ts` | Passed |

## Open for review

- A check with a 10-second interval gets one retry instead of two. See the [brief](probe-retries.md).
