# Pocket CLI

Demo task: a sample brief in the same format as the real ones in `completed/`.

## Why

My agents should be able to use Pocket the way I do from the phone: see what is failing, read a check's history, open a task. Today they would have to learn the codebase or call the HTTP API by hand.

## Change

- A `pocket` command with a few read-only subcommands: `status`, `checks [--problems]`, `check <id>`, `incidents`, `tasks [backlog|doing|completed]`, `task <slug>`.
- Plain text by default, `--json` for machines. Exit code 1 when the overall status is failed, so a script can act on it.
- It talks to the same API as the app, over the private entry, with the owner's identity. No new server routes unless one is missing.
- No commands that change state in this slice.

## Security

The CLI gets no more access than the private entry already gives the owner. It never reads or prints secrets, report tokens or the Agents key.

## Tests

Against the demo stack: every subcommand, plain and `--json`, and the exit code with and without an open incident.

## Limits

- Do not commit until the review passes.
- Ask before adding a dependency.

## Done when

- An agent can answer "is anything failing, and since when?" with one command.
- Every suite passes. Write the result to `pocket-cli-result.md` beside this file.
