# Export check history as CSV

Demo task: a sample brief in the same format as the real ones in `completed/`.

## Why

I want to see a month of results for one check in a spreadsheet, for example to show a client how often their site was slow.

## Change

- `GET /api/checks/{id}/history.csv`: owner-only, streamed, the last 30 days, columns `ran_at, status, duration_ms, summary` in that order.
- A **Download CSV** button on the check page.
- No new dependency.

## Tests

Real PostgreSQL with 10 000 results: the export is complete and memory stays flat. A browser test downloads the file from the check page.

## Limits

- Do not commit until the review passes.
- Ask before adding a dependency.

## Done when

- The button downloads the file on a phone and on a desktop browser.
- Every suite passes. Write the result to `export-check-history-result.md` beside this file.

## Live state

- Agent `export-history` is working on it; the server part is done.
