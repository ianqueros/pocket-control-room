# How Pocket is built with coding agents

Pocket was written by AI coding agents working from Markdown task briefs, with review gates between every step. This page describes the process; the [demo task tree](../demo/tasks/) shows the file format, and Pocket's own **Tasks** page is the reader for it.

## The task tree

Tasks are Markdown files in a Git repository. The folder is the status:

- `backlog/`: not started.
- `doing/`: in progress, or waiting for review or a decision.
- `completed/`: done and reviewed.

A task is `<task>.md` (the brief). The agent that does the work writes `<task>-result.md` beside it. While a task is in `doing/`, its **Live state** section says who works on it, where, and the next step.

## The brief

Each feature started as one brief with the same sections:

- **Why**: the problem, in the owner's words.
- **Change**: what to build, and what not to build yet.
- **Security**: trust boundaries and what must stay private.
- **Tests**: run like production. Real PostgreSQL (testcontainers), real HTTP between services, real task files, the real collector scripts. A mock needs a written reason beside it.
- **Limits**: no commit before review, ask before adding a dependency, never touch the running deployment.
- **Done when**: observable results, and the path of the result file.

Large features were split into slices. Each slice was one task in `doing/`, reviewed and committed before the next one started.

## Review gates

```mermaid
flowchart LR
  Brief --> Agent[Coding agent implements]
  Agent --> Result["-result.md: changes, checks run, deviations, open questions"]
  Result --> Review{Review}
  Review -- findings --> Agent
  Review -- accepted --> Commit[Commit and deploy]
  Commit --> Completed[completed/]
```

1. **Result file.** The implementing agent lists every check it ran after its last edit, with the result, and every deviation from the brief with its reason.
2. **Independent review.** An orchestrating agent reads the diff and re-runs the suites itself instead of trusting the report. For the UI, a separate tester agent drove the app in real browsers (Chromium and WebKit, phone and desktop sizes) and filed findings that went back to the implementer.
3. **Owner gate.** The owner approves anything that touches production: root changes on a host are prepared as one reviewed script and run by the owner; cutovers and public exposure happen only after the owner's review.

## What the agents follow

[AGENTS.md](../AGENTS.md) holds the repository rules every agent reads first: where code goes in each service, which checks to run, and the security and deployment constraints.
