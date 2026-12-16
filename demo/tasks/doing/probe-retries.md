# Retry failed probes before alerting

Demo task: briefs like this one drove the agents that built Pocket.

## Why

A single dropped packet opens an incident and wakes me up. Retry inside the same run, and alert only when the failure lasts.

## Change

- HTTP, TCP, TLS and canary probes retry a failed attempt up to twice in the same run. Collector and report checks do not retry.
- Record the attempt count and each error in the run's evidence.
- Fit the wait between attempts inside the check interval.

## Tests

Run like production: real PostgreSQL, real HTTP targets. No mocks unless the real dependency makes the test impossible; write the reason beside it.

## Limits

- Do not commit until the review passes.
- Ask before adding a dependency.

## Done when

- A flaky target that recovers on the second attempt records one OK run with two attempts.
- Every suite passes. Write the result to `probe-retries-result.md` beside this file.

## Live state

- Agent `probe-retries` finished; waiting for review.
