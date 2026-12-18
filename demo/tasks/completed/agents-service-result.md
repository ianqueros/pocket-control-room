# Pocket agents service: result

Real result from Pocket's history, shortened and lightly edited for publication: it keeps the decisions, checks and limits of each slice, and removes host names, private paths, install transcripts and commit IDs.

## Slice 1: read-only service core

- Go service in `agents/`. It listens only on its Unix socket (parent `0700`, socket `0600`) and refuses to start unless herdr reports protocol 22. Both GET routes require exactly one timing-safe owner-login match. No CORS; authenticated `OPTIONS` returns 405.
- History follows `parentId` from the last complete entry, so only user and assistant text on the active branch of the session tree is returned. The index is incremental: it resets on inode replacement or truncation and waits for a newline before advancing.
- **Verified:** `cd agents && go test -race -count=1 -v ./...` passed. Real Unix HTTP and an isolated, named herdr server verified branch filtering, preview, pagination, and branch switching after a partial line completes. Only the protocol-mismatch test used a fixture responder.
- **Tailscale Serve:** `--set-path=/api/agents` strips the mount prefix and supports `unix:/absolute/path` targets (checked in the Tailscale source for the installed version).

## Slice 2: prompts and uploads

- Uploads check PNG, JPEG and WebP magic bytes, stream at most 10 MiB into a private `0600` file, and expire after seven days.
- A prompt resolves images to confined regular files, checks the current omp session through a fresh herdr snapshot, and sends `agent.prompt` over the socket. Conflicts return `session_changed` or `agent_blocked`.
- **Protocol limit, accepted:** herdr 22 has no session precondition on `agent.prompt`. The service checks immediately before submission, but a transition between the two calls cannot be ruled out without herdr support.

## Slice 3: password prompts

- A prompt counts only with the anchored sudo prompt line **and** a foreground `sudo` or `sudo-rs` process. The service checks the foreground process group in `/proc`, requires owner UID 0 and effective UID 0, and binds the fingerprint to the PID and start time as well as the visible text.
- The secret is rejected if empty, over 256 bytes, or containing control characters. The service rechecks the pane and fingerprint, returns `409 password_prompt_changed` on a mismatch, and otherwise sends the secret and Enter in one call. It never persists, logs or returns the secret.
- **Verified:** an isolated fixture process named `sudo` was rejected when unprivileged; the tests cover process-bound fingerprints and rejection without typing.
- **Protocol limit, accepted:** herdr 22 has no atomic read-and-send. The process check does not prove which member of a foreground group printed the line.

## Slice 4: app views

- Agents navigation, workspace-grouped list, password banners, and a paginated Markdown conversation polled every three seconds only while visible. Agent Markdown cannot embed raw HTML or remote images. The gateway never proxies `/api/agents`; only Tailscale Serve routes it.
- **Verified:** app typecheck, lint, format and unit tests (81); browser tests for Agents in Chromium and WebKit (4). Browser tests stub only `/api/agents`, because the real host service would need herdr and its lifecycle inside Compose.

## Slice 5: shared key

- After the owner check, one Bearer key, compared as SHA-256 digests in constant time. The hash file is re-read per request, so `pocket-agents new-key` rotates without a restart. The app sends the key only to Agents endpoints and asks again on `401`.
- **Verified:** `go vet`, `go test -race` (including live rotation and unsafe-file rejection), app checks (93 tests), Agents browser tests (6).

## Slice 6: install

- `scripts/install-agents.sh` and a hardened user unit (no-new-privileges, seccomp). Through Serve, a missing or wrong key returns `401` from the owner's devices; the VPS cannot reach the route; the gateway returns `404` for `/api/agents`. Ian checked the key, list, status and messages on the phone. Rollback: `install-agents.sh --remove`.

## Slices 7–11: from daily use

- **Slice 9, composer draft (decided by Ian).** A Pocket message is pasted into omp's composer at the cursor, so an unsent draft would be sent with it. A small omp extension serves the draft on a private per-session socket; Pocket returns `409 draft_present` and the app asks Overwrite, Append or Cancel. Verified with a real omp session in a throwaway herdr workspace, including that ghost prediction text is not reported as a draft. Limit: the clear and the send are two calls.
- **Slice 10, blank space below the composer.** Root cause: a `sr-only` span in the "working" indicator escaped the non-positioned scroller and made the document as tall as the conversation (5485 px in an 839 px viewport). A new browser test resizes the viewport as a keyboard would; it failed before the fix and passes now.
- **Slice 11, messages did not scroll on the phone.** Root cause: a flex item kept `min-height: auto`, and the pull-to-refresh hook treated every downward drag as a pull. Fixed both; a new touch test failed before the fix. Ian confirmed the fix on the phone. Not verified: iOS touch scrolling (Playwright cannot send touch scrolls to mobile WebKit).

## Checks at close

`go vet ./... && go test -race -count=1 ./...` in `agents/`; `bun test` for the extension (6); app typecheck, lint, format and unit tests (105); full browser suite (38 passed, Chromium and WebKit).
