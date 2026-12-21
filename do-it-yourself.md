# Do it yourself

This is the seed for Pocket. You can rebuild Pocket from it, or only the parts you need, without reading the code. Give it to your coding agent or work from it yourself. Change the decisions that don't fit your setup, and keep the invariants you agree with.

It is written as one large brief, the same format every Pocket feature started from: the problem, then modules with their requirements, security rules, tests and a "done when". Each module stands alone. The numbers are the ones that held up in daily use. Ports, file names and libraries are left out on purpose; pick your own.

This repository is one implementation. Where it helps, a module names the files that implement it, but nothing here depends on them.

## The problem

One person looks after a handful of servers, sites, backups and coding agents. Failures are found late: when the thing is needed, or when someone else reports it. More often there is no failure to find, only uncertainty. Did the backup run? Has a config file on a server drifted from the repository? Is that site up? And the agents that do much of the work live in terminal sessions that are hard to reach from a phone.

Build one owned place, used mainly from a phone, that answers "what is the real state of the things I am responsible for" and lets the owner steer agent work from anywhere.

## Shape

- **One owner, one machine.** No multi-user, no tenants. The owner's identity comes from the network layer (for example Tailscale) or from a passkey session; there are no passwords for daily use.
- **Phone first.** An installable PWA that works the same on a desktop. Each status has a symbol and a word as well as a color.
- **Self-hosted.** Docker Compose, PostgreSQL for state. The only external services are alert delivery (Telegram, email).
- **Hardened by default.** Every container runs as non-root, with a read-only filesystem and no capabilities. The database sits on an internal network. Only the app gateway binds a port, on loopback. Every API response is parsed against a schema at the client boundary.
- **Not goals:** dashboards or metrics beyond 30 days of results, a remote terminal, a general monitoring product.

Suggested stack, as used here: React and TypeScript for the PWA, a small Node gateway for sessions and the content security policy, FastAPI with async SQLAlchemy for state and alerts, Go for the probe worker, the task reader and the agents service.

## Module 1: checks

### Requirements

- Check types:
  - **HTTP**: status code, with an optional expected text or JSON value. Don't follow redirects.
  - **TCP**: connect.
  - **TLS**: certificate validity and days to expiry.
  - **Canary**: tests the probe network itself.
  - **Collector**: a read-only script on each server.
  - **Report**: pushed by hosts; see module 3.
- Checks come from a private JSON file outside the repository. Set `POCKET_CHECKS_FILE` to its absolute path. Keep IDs stable so history survives edits. Use no credentials in targets.
- A worker schedules the probes and posts results to the server over an authenticated internal API, with its own token. The browser can never reach that API.
- **Retries within a run.** HTTP, TCP, TLS and canary probes retry a failed attempt up to twice, 15 seconds apart. The wait shrinks so a retry never overlaps the next scheduled run. A run fails only when all its attempts fail. Each result stores the attempt count and every error. Collector and report checks don't retry.
- **Probe-network canary.** Make an HTTPS request by hostname to two independent, well-known endpoints. Either one answering means the network is up. When a target fails, the worker uses a recent canary verdict or runs the canary. If the network is down, the target shows "probe problem" and the failure does not count toward an incident. A successful target result always counts.
- **Collector.** A script on each server, run over SSH as a monitor user that is restricted to one forced, read-only command. It reports disk, memory, load, accepted and failed SSH logins, login users and authorized keys, listening sockets, firewall state and failed scheduled jobs. The worker pins the SSH host key.
  - Derived checks fail on new users or keys after a baseline. The owner accepts a new baseline explicitly.
  - Listening sockets are compared against an allowlist.
- Keep results for 30 days.

### Tests

Use real HTTP and TCP servers in tests, not mocks. Cover:

- Retry success on the second attempt.
- Retry exhaustion.
- Short intervals shrinking the retry wait.
- Reuse of a recent canary verdict.
- The real collector script running against fixture system files.

### Done when

The board shows every check with its latest status and history. A probe that recovers on its second attempt records one OK run with two attempts.

*Reference: `worker/`, `collector/pocket-collect`.*

## Module 2: alerts that do not cry wolf

An alert must mean a confirmed failed state, not one failed request. Without these rules, one evening of network blips produced 84 incidents and 174 messages in 36 hours.

### Requirements

- **Open an incident** only when both conditions hold:
  - At least 2 failed runs in a row (configurable per check).
  - Continuous failure for the duration set by severity: high 3 min, medium 10 min, low 30 min, canary 5 min. These values are configurable, with a per-check override.
  
  Any OK result resets the timer.
- **Pending.** A failing check that has not met the rule shows as Pending, with "failing for N min". Pending appears in the counts but not in the overall headline.
- **Stale.** A check is stale after three missed intervals. Its failure timer starts then, but only while the worker keeps reporting. If the worker itself is silent for three times the shortest interval (at least 5 min), open one Worker incident instead of many stale ones. After a restart, every check gets three intervals of grace.
- **Recovery** needs at least 2 OK runs over at least 5 minutes. A fail, warning, stale or probe-problem result interrupts recovery.
- **Flapping.** Three incidents for one check within an hour mark it Flapping. Send one flapping notice and suppress its open, recovery and reminder notices. Send one "stable again" notice after an hour without a state change.
- **Routing.**
  - Low severity: shown on the board and in the daily summary only.
  - Medium and high: grouped into 2-minute windows.
  - Quiet hours: high still sends. Medium waits until quiet hours end, and if it closes before then it only appears in the summary.
  - Send one daily summary and daily reminders for open medium and high incidents.
- **Delivery.** Keep pending changes, groups and retries in the database. Each message is retried under one idempotency key. Show the last send time and last error of each channel on the board, and provide a test-alert action for each channel.

### Tests

Run against real PostgreSQL, with local HTTP stand-ins for Telegram and email and a settable clock. Must include a **replay test**: feed the stored result pattern of a one-minute blip on a 60-second high-severity check and assert that no message is sent. Also cover:

- Pending to alert at the right minute.
- Low severity going to the summary only.
- The recovery delay.
- Flapping, with its suppression and "stable again" notice.
- Canary suppression.

### Done when

A one-minute network blip produces no message, and a real outage alerts within the severity's duration.

*Reference: `server/src/pocket/domain/alerts.py`, `server/src/pocket/store/incidents.py`, `server/tests/test_alerts.py`; the original brief is in `demo/tasks/completed/alert-policy.md`.*

## Module 3: backup reports

Silence must not hide a job that never ran.

### Requirements

- A backup job pushes one result per check: `ok`, `warn` or `fail`, with start and end times, a summary and small evidence. Never send logs, file contents or credentials.
- Each host has its own random token. The server stores only token hashes, and each token may update only its own host's checks.
- Each report check declares a schedule, a grace period and an optional maximum age. A failed report, or one overdue past its grace, opens an incident immediately: it is already a final state. A good report closes the incident, with no recovery delay.
- **Spool on the host.** The hook makes one short attempt. On failure it keeps the original report in a root-only spool. A timer sends spooled reports oldest first and deletes each one only after the server accepts it. Drop spooled files older than seven days, and log the drop.
- Replays keep their original run times. A replay that proves the job ran on time clears a late incident that has not been announced yet.

### Tests

Run the real spool script with a real server. Cover:

- Exit codes kept.
- Oldest-first replay.
- An on-time replay retracting a late incident.
- An overdue report opening an incident.

### Done when

Unplugging the network during a backup still leads to a correct report once the network returns, and a job that never runs is reported overdue.

*Reference: `scripts/host/pocket-report`, `scripts/host/pocket-report-job`, `server/src/pocket/api/checks.py`.*

## Module 4: configuration drift

### Requirements

- Each host hashes its deployed configuration files (SHA-256, plus size, mode and owner) and reports them hourly. File contents never leave the host.
- The configuration repository generates a manifest of the expected hashes for each host. Each source has a namespace and a canonical repository-relative path. Home paths keep their configured `~user/` key in both the manifest and reports.
- Pocket compares the two and lists changed, missing and unlisted paths. Only the reader service mounts the manifest, read-only; the server fetches it over internal HTTP.
- If the manifest is unavailable, say so and keep the previous comparison.

### Done when

Editing a deployed file by hand shows that path as changed within an hour, and nothing in Pocket can read the file's contents.

*Reference: `scripts/host/pocket-deployed-files`, `demo/hosts/manifest.json`.*

## Module 5: task reader

### Requirements

- Read a Git-tracked Markdown tree where the folder is the status: `backlog/`, `doing/`, `completed/`. A brief is `<task>.md`; its result is `<task>-result.md` beside it.
- Render Markdown with raw HTML disabled. Links between task files work.
- Render Mermaid diagrams. A broken diagram shows its error and source.
- **Images**: relative images load from inside the tree only. Allow only PNG, JPEG, GIF, WebP and SVG. Refuse hidden paths, `..`, and symlinks that lead outside. Show external images as their alt text and a link, never load them.
- The reader is read-only and can run on another host; its base URL is configuration.
- Never put private task data in an offline cache.

### Done when

A brief with a diagram, a relative image and a link to another task renders on the phone. A symlink pointing outside the tree is refused.

*Reference: `tasks/`.*

## Module 6: agents from the phone

The owner's coding agents run in terminal sessions on a workstation, inside a multiplexer that has a socket API (here: herdr). Reaching them over SSH from a phone is slow, and the session drops when the app goes to the background. The phone needs a narrow interface, not a terminal.

### Requirements

- List agents with their status and a short preview of the last answer.
- Read a conversation: user and assistant text only, no thinking, tool calls or tool results. Poll every few seconds while the page is visible.
- Send a message with images. Reject the send with a conflict when the agent's session changed since the page loaded.
- If the agent's composer holds an unsent draft, don't paste over it. Show the draft and let the owner overwrite, append or cancel.
- **Answer a sudo prompt**, under the security rules below.

### Security

Anyone who can send a prompt can run code as the owner, so the service limits everything else.

- Run as a host service listening only on a Unix socket (directory `0700`, socket `0600`), never TCP. On loopback, any local process could forge the owner header.
- Route it from the network edge directly to the socket. The app server, worker and database never see prompts, output, images or passwords: a compromised server must not reach the agents.
- Every request needs both the owner identity and a separate key that only the phone holds. Store only the key's hash, compare it in constant time, and allow rotation without a restart.
- Changing requests need an intent header and the right content type. No CORS.
- No free keys, no commands, no arbitrary file reads. Each endpoint does one fixed operation. A pane must appear in a fresh listing before it receives input.
- Send text through the multiplexer socket, never as a CLI argument: arguments are visible in `/proc`.
- **Sudo.** A prompt counts only when its line matches **and** the foreground process is `sudo`, running as root. Bind a fingerprint to that process's PID and start time. Before typing, read the pane again and type only if the same prompt is still there. Otherwise, after a timeout, the password would go to a shell and its history. Never log, store or return the secret.
- Never log request bodies.

### Tests

Run real Unix-socket HTTP against an isolated multiplexer instance. Cover:

- Branch-following history.
- Session-change conflict.
- Upload limits by magic bytes.
- A fake `sudo` process without root being refused.
- A password not typed after the prompt is gone.

### Done when

From the phone: see the agents, read an answer, send a message with an image, and answer a sudo prompt. A request missing the key, the owner identity or the intent header fails.

*Reference: `agents/`; the original brief is in `demo/tasks/completed/agents-service.md`.*

## Module 7: access from anywhere

### Requirements

- **Two entries, one hostname.**
  - **Private** (VPN only): the network identity of the owner is enough. Only this entry allows passkey enrollment, a fallback password login and host reports.
  - **Public**: serve only the sign-in shell, its assets and the authentication exchanges until a session exists. Enrollment, password login and report routes return 404 there, even with a session.
- The listener decides the zone. Discard client-supplied zone and identity headers on the public entry. Keep both listeners off the backend services network so peer containers cannot forge Tailscale owner identity at the gateway.
- The server accepts gateway zone and owner headers only with a matching gateway proof. The deploy script creates a random, owner-only secret file mounted read-only into only the gateway and server. The gateway sends its own proof on every server request, never a client-supplied copy; workers still use only their separate bearer API. Never log or forward the gateway proof to other services.
- **Passkeys (WebAuthn).** Use the exact hostname as RP ID and check the full origin, port included. Require user verification. Challenges are short-lived and single-use.
- **Sessions.** Random, opaque access and refresh cookies: Secure, HttpOnly, SameSite=Strict, no Domain, bound to their zone (cookies cross ports). Store only hashes. Access tokens last up to 15 minutes. A refresh rotates both tokens, and reuse revokes the session. Require a new login after seven days. The owner can list and revoke sessions from the command line.
- **Content security policy.** No inline scripts or styles. If a renderer such as Mermaid needs inline styles, run it in a separate same-origin frame with its own policy, and show the returned SVG as an image.
- Rate-limit authentication. Never log cookies, credentials or bodies.

### Accepted risks (decide your own)

- Local processes on the workstation can supply the private owner header through the loopback listener. The gateway proof is reusable on the private container network; it does not protect against an attacker able to read that traffic or the secret file.
- Public access includes the Agents page and sudo entry, so a compromised browser or gateway could read what is typed there.

### Done when

On cellular, with the VPN off: sign-in works, private routes return 404 even with forged headers, and revoking the session forces a new login. Over the VPN, host reports still arrive.

*Reference: `app/gateway.mjs`, `server/src/pocket/api/auth.py`.*

## Module 8: subscription usage

- The dashboard shows the owner each Claude and Codex plan's 5-hour and 7-day usage, reset
  countdown, saved reset count where available, and the time the provider was last fetched.
  Mark 70% as a warning and 90% as critical, with words as well as color.
- Fetch on the workstation as the signed-in owner. Hand the gateway a read-only snapshot
  containing only allowlisted plan and provider labels, usage numbers and times. Credentials,
  account IDs, emails, and organization details do not leave the workstation's collector.
- Retain the last report when collection fails. Mark reports older than 15 minutes stale,
  and never imply that a past reset time means the quota has recovered.
- Verify the dashboard at phone and desktop widths in light and dark. Exercise unavailable
  data and confirm unauthenticated requests cannot read the snapshot.

## How to work on it

- **One brief per change**, with sections Why, Change, Security, Tests, Limits and Done when. Split large changes into slices that are each reviewed before the next one starts.
- **Write a result file beside the brief**: what changed, every check run after the last edit with its result, every deviation with its reason, and anything left open.
- **Test like production**: real PostgreSQL, real HTTP between services, real files and scripts, browser tests against an isolated stack. When a mock is the only option, write the reason beside it.
- **Keep one command that runs everything CI runs** (here `make ci`). Whoever writes the code, a person or an agent, goes through the same gate.
- **Changes that need root on a host** are one reviewed script, run by the owner.
