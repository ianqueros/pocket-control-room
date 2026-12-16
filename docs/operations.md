# Operating Pocket

How Pocket is deployed and run for real: Tailscale, secrets, host reports, alerts and security. For the local demo, see the [README](../README.md#quick-start).

Agents lets you read conversations, send prompts and images, and answer a verified sudo prompt; it does not expose a terminal or task editor.

## Run and deploy

Requires Docker Compose, Tailscale, `jq`, and OpenSSL. Deploy or redeploy from the repo root:

```sh
./scripts/deploy.sh
```

Copy `checks.example.yaml` to `checks.yaml` and `alerts.example.json` to `alerts.json`, then edit both. The script derives the owner login from Tailscale and reads `~/.config/pocket/db-password` (file `0600`, directory `0700`). It creates a random password on first deploy. Back up this file securely with the database: restore the same password before redeploying an existing PostgreSQL volume. Deleting the file does not rotate the database password.

The script manages `~/.config/pocket/worker-token` the same way. To rotate it, replace that file with a new random token (mode `0600`) and redeploy both the server and worker together.

Set `POCKET_TASKS_DIR` to your task tree and `POCKET_MANIFEST_DIR` to the directory with the deployed files `manifest.json`. The private and public listeners bind only to loopback (`POCKET_HTTP_PORT=18476`, `POCKET_PUBLIC_HTTP_PORT=18477`). App startup does not require the tasks service to be up. PostgreSQL, FastAPI, the tasks service and the Go checks worker have no published ports. Alembic runs on server startup.

Expose the app gateway through Tailscale Serve on port 8443 (tailnet only):

```sh
tailscale serve --bg --https=8443 http://127.0.0.1:18476
```

To withdraw only public access, use the Funnel rollback below. Do not turn off Serve: host reports use it.

The app gateway reads `POCKET_TASKS_BASE_URL` at runtime. It defaults to the Compose tasks service. For a separate tasks host, run the same Go container there with its read-only task mount and publish it only on loopback behind Tailscale Serve. Set the app's base URL to that tailnet HTTPS endpoint. The requesting host must be permitted to reach it and its Serve identity must match the configured owner; tagged devices without an owner identity won't pass this check. The browser still uses one origin.

## Public access from the phone

Read the [access design](specs/public-access.md). Do not publish the private port. The two HTTPS origins must use the same hostname. Set both origins to the machine's MagicDNS HTTPS name (`tailscale status --json | jq -r .Self.DNSName`, without the trailing dot): `POCKET_PRIVATE_ORIGIN` with `:8443`, `POCKET_PUBLIC_ORIGIN` without a port, and no trailing slash.

1. With the owner present, check `tailscale serve status` and `tailscale funnel status`. Leave the private mounts on 8443 intact. Stop if 443 is in use. Confirm MagicDNS and HTTPS are on. In the tailnet policy, check `nodeAttrs` for `funnel` on this workstation. If absent, have the administrator add it for this node only. No new network grant is needed.
2. Back up the database and keep the previous image and configuration for recovery. Check `systemctl --user is-active pocket-agents.service`. Run `./scripts/deploy.sh`. Wait for the private board and Agents page to work. Set the private fallback password with `docker exec -it pocket-server-1 pocket password set`. Enter it only at the hidden prompt.
3. On the phone with Tailscale on, open the private URL and register a passkey. Use the same passkey provider in the public app. Check that the public listener denies access to data without a session and returns 404 on the private paths below before publishing.
4. With the owner's approval, run `tailscale funnel --bg --https=443 http://127.0.0.1:18477`. Check `tailscale funnel status`. Allow up to ten minutes for DNS.
5. On cellular with Wi-Fi and Tailscale off, open the public URL. Check the sign-in screen and cancel once. Sign in with user verification. Open checks, alerts, a task and Agents. Enter the separate Agents key on the new origin. Do not send a real prompt or password as a test. Install the PWA, reopen it and check sign-in there too. Browser and installed app storage can differ.
6. From outside, POST `{}` to `/api/auth/register/options`, `/api/auth/register/verify`, `/api/auth/password` and `/api/reports/test`. Each must return 404, even with forged `X-Pocket-Zone: private` and `Tailscale-User-Login` headers. Revoke the test session, then reload. Verify that login is required again. Check private reports still arrive.

On the workstation, list session IDs and revoke one or all (default Compose project):

```sh
docker exec pocket-server-1 pocket session list
docker exec pocket-server-1 pocket session revoke "$session_id"
docker exec pocket-server-1 pocket session revoke --all
```

Each access token lasts up to 15 minutes. Refresh rotates both tokens. Reuse revokes the session. After seven days, sign in again. If a passkey is compromised, revoking sessions alone does not prevent a new login. Disable Funnel immediately and retire the compromised passkey before reopening access.

**Public rollback:** `tailscale funnel --bg --https=443 http://127.0.0.1:18477 off`, then revoke all sessions. Remove only policy additions made for this release. Check public failure over cellular, private access on 8443 and report delivery. Do not reset Serve.

## Agents

- After applying the tailnet ACL, run `./scripts/install-agents.sh` on the workstation as the owner user (no sudo). On first setup, run `~/.local/bin/pocket-agents new-key` in its own private pane, save the key, then rerun the installer. The installer puts `POCKET_OWNER_LOGIN` in `~/.config/pocket-agents/env` (`0600`).
- Static build, normally done by the installer: `mkdir -p "$HOME/.local/bin" && (cd agents && CGO_ENABLED=0 go build -trimpath -buildvcs=false -ldflags='-s -w' -o "$HOME/.local/bin/pocket-agents" .)`.
- Mount the private socket: `tailscale serve --bg --https=8443 --set-path /api/agents "unix:$HOME/.local/state/pocket-agents/agents.sock"`.
- Enter the key on the phone. To rotate, run `~/.local/bin/pocket-agents new-key` and enter the new key; no restart is needed. Roll back with `./scripts/install-agents.sh --remove` (keeps the app route and local files).
- Draft check: the installer also copies `agents/omp-extension/pocket-agents-draft.ts` to `~/.omp/agent/extensions/` (it refuses to overwrite a file it did not install; `--remove` removes only its own copy). The extension serves a private per-session socket under `~/.local/state/pocket-agents/editors/` that can only read the composer draft or clear it if it still matches a SHA-256. When an omp composer holds an unsent draft, a Pocket message returns `409 draft_present` and the app asks Overwrite, Append or Cancel; ghost prediction text is not a draft. Restart running omp sessions after installing: a session without the extension shows "Cannot see the composer" and sends as before.
- Private Agents bypasses Compose. Public Agents requires a valid Pocket session. Both require the phone's separate key. Prompts can run code as the owner user; treat the key accordingly. The host stores only its hash.
- When the socket exists, `scripts/deploy.sh` adds `compose.agents.yaml` to mount only the socket in the gateway, not the editor sockets or upload directory. After Agents restarts, run `./scripts/deploy.sh` again to bind the new socket. If the socket is absent at deploy, the rest of Pocket works but public Agents is unavailable.

## Checks

Edit `checks.yaml` and redeploy to add or update checks. The file uses JSON syntax (a subset of YAML), so no YAML parser is needed. Keep check IDs stable to preserve history. Use public HTTPS URLs for HTTP checks, `host:port` for TLS and TCP checks, and no credentials in targets. HTTP does not follow redirects. TCP on the tailnet uses the host's routes; the worker has no access to the Tailscale socket.

The board shows each check's latest status and history. Results are kept for 30 days.

Pocket's **Probe network** check tests HTTPS by hostname on Cloudflare and Google. A response from either means the network is reachable. After a target probe fails, the worker uses a recent canary verdict or runs the canary. If both destinations are unreachable, the target shows **Probe problem** and its failed run does not count toward an incident. A successful target result still counts. Remove the canary from `checks.yaml` to turn off this behavior.

On the board, problem groups open by default. Changes to a group's status reset its open or closed choice. Select **Problems only** to hide groups that are OK. Pull down from the top on a touch screen, or reload the page. If the checks API stops responding, Pocket keeps the last snapshot in the open board and shows its age.

A `collector` check runs `collector/pocket-collect` on a server through one read-only
SSH command every five minutes (`collector/pocket-monitor.sudoers` limits the monitor
user to that command). Deploy mounts `~/.config/pocket/collector-key` (mode `0600`)
read-only in the worker only. The collector definition pins the SSH host key. The Listening sockets check
uses the allowlist in `checks.yaml`; review new sockets before adding them.
The first complete user and key report sets the baseline. Later additions
fail the check. Verify each addition, then select **Accept baseline** on
the Login users and authorized keys check page.

Report checks are not polled. Each backup unit posts one result per check to
`POST /api/reports/<check-id>` over Tailscale. The request uses a bearer token
for its host instead of the owner header. `report_host` limits which checks
that token can update. The server mounts `~/.config/pocket/report-token-hashes.json`
read-only (mode `0600`), a JSON object that maps each host to the SHA-256 hex
digest of its token, without the trailing newline. Generate a distinct
32-byte random hex token per host and keep it in `/etc/pocket/report-token`
(mode `0600`, readable by the reporting service). To rotate a token, replace
the host file and its digest, then redeploy Pocket. Do not send logs, file
contents or credentials in report evidence.

On each backup host, install `scripts/pocket-report` as `/usr/local/bin/pocket-report`,
`scripts/pocket-report-job` as `/usr/local/libexec/pocket/report-job` and the
`pocket-report-flush` units, as root. Hook the backup unit with a drop-in like
`scripts/backup-service-pocket-report.example.conf`. Backup hooks make one short attempt, then keep
the original JSON in `/var/lib/pocket-report/spool/` (root only). The
`pocket-report-flush.timer` runs after boot and every 10 minutes. It sends the
oldest report first and removes it only after Pocket accepts it. Failed sends
stay queued; files older than seven days are removed and logged. Check
`journalctl -u pocket-report-flush.service` for flush errors.

Set `report_schedule` and `report_grace_seconds` to the job's schedule and
the time allowed for a late report. An optional `report_max_age_seconds`
limits how old a report can be. A failed or overdue report opens an incident
without waiting for a second failure. Pocket gives jobs their normal grace
after a server restart, independently of the worker. A report can send `warn`,
for example when an optional archive disk is missing.
Replay uses the original run times. A report that proves the job ran on time
clears an unannounced late incident; sealed alerts keep their delivery history.

### Deployed files

The **Deployed files** group compares SHA-256 hashes from hourly host reports
(`scripts/pocket-deployed-files`) and the collector with a manifest generated from
the repository that holds the hosts' configuration. It lists changed, missing,
and unlisted paths from those reports. Neither side sends file contents. See
`demo/hosts/manifest.json` for the format.

Only the tasks service mounts `POCKET_MANIFEST_DIR` read-only. Pocket gets the
manifest over internal HTTP and does not mount that repository on the server. For a separate monitor host,
set `POCKET_DRIFT_MANIFEST_URL` to the authorized tasks service's full URL for
`/internal/deployed-files/manifest` over the private network. The app gateway
does not expose the endpoint. If the manifest is unavailable, Pocket shows that
state and keeps the previous comparison.

## Task reader

The task reader draws ` ```mermaid ` blocks as diagrams. If a diagram has an error, the reader shows the error and the source. Images with a path relative to the task file (for example `![chart](images/chart.png)` or `../completed/x.png`) show from the task folder. Tap an image to see it full size. Pocket does not load outside images: it shows their alt text and URL as a link.

The tasks service serves only PNG, JPEG, GIF, WebP and SVG files under the tasks root, read-only. It refuses hidden paths, `..`, and symlinks that lead outside the root. An SVG opened on its own cannot run scripts.

## Theme

Colors, radii and fonts are in `app/src/theme/theme.ts`. See [app/src/theme/README.md](../app/src/theme/README.md).

## Alerts

Put `telegram_bot_token`, `telegram_chat_id` and `resend_api_key` in `~/.config/pocket/` (mode `0600`). Deploy mounts only these files read-only in the server. The server runs as the local file owner so that the modes can stay unchanged. Configure the sender, recipient, Pocket URL and schedule in `alerts.json`.

### When Pocket alerts

- HTTP, TCP, TLS and probe-network checks retry a failed attempt up to twice in the same run. They wait 15 seconds between attempts, or less if the check has a short interval. The run fails only when all its attempts fail. Its history shows the attempt count and any errors. Collector and report checks do not retry.
- A failed probe opens an incident after two consecutive failed runs by default and enough time without a good result: **3 minutes** for high severity, **10** for medium, **30** for low and **5** for the probe network. Any OK result resets the failure timer. Set the times in `alerts.json`; set `failure_duration_seconds` or `failures_to_fail` in `checks.yaml` to override a check. Until both limits are met, the board shows **Pending** and the time since the first failure. Pending appears in the counts but does not change the overall headline.
- A probe is stale after three missed intervals. Its failure timer starts then, but only while the worker keeps reporting. After Pocket restarts or the worker returns, checks have three intervals to report again. If the worker itself stops reporting for three times the shortest interval (at least five minutes), Pocket opens one high Worker incident instead of separate stale incidents. A collector outage shows its derived checks as stale without duplicate incidents.
- An open probe incident closes only after at least two OK results over at least five minutes. A failed, warning, stale or probe-problem result interrupts recovery.
- Three incidents for the same probe in an hour mark it **Flapping**. Pocket groups one flapping notice, then suppresses its open, recovery and reminder notices. After an hour without a change, it groups one stable-again notice with the current state.
- Failed or overdue backup reports and deployed-file warnings can open immediately. A good report or clean comparison closes those incidents without the probe recovery delay. Each failed scheduled job reported by the collector opens a separate incident. The incident closes when the job leaves the report window, without a recovery notice.
- Low-severity incidents appear on the board and in the daily email only. Pocket groups medium and high alerts and recoveries in two-minute windows. High alerts send during quiet hours. Medium alerts wait until quiet hours end; if the incident closes before then, it appears only in the daily email. Pocket also groups daily reminders for open medium and high incidents.

The daily email shows the overall status, open incidents, recent recoveries, warnings and Pocket downtime. Telegram shows one overall-status line. The board shows when each channel last sent a group and its last error. PostgreSQL keeps pending changes, grouped deliveries and retries. Resend retries use the same key for the entire message. If Telegram accepts a message just before Pocket loses the response or stops, the retry can send a duplicate.

Send a test to both channels from **Alert channels** on the board, or run:

```sh
./scripts/deploy.sh test-alert
```

This runs `pocket test-alert` in the server container and reports each channel separately. A failed attempt stays queued for retry.

## Security

The private listener accepts the Serve owner identity or a private session. The public listener requires a passkey session for data, regardless of identity headers. The listener sets the zone. Test alerts and baseline approval require an explicit intent header. The worker authenticates to the server with its own bearer token on a separate Compose network; the gateway does not forward worker endpoints. Task Markdown is rendered with raw HTML disabled. The app does not store private task data in an offline cache.

The app's Content Security Policy allows no inline styles. Mermaid needs them while it draws, so it runs in a hidden same-origin frame, `/diagram.html`, the only page whose policy allows inline styles. The app sends it only the diagram text and shows the SVG it returns as an image, where scripts never run.

**Accepted risk:** Local processes can supply the private owner header. Public Agents includes sudo entry. A compromised browser or gateway could read that input. Never publish a backend, an Agents socket or the private gateway.

