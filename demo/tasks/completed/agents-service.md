# Pocket agents service

Real brief from Pocket's history, lightly edited for publication: host names, user names and private paths are removed or made generic.

I use Termius and Tailscale to reach my omp agents from the phone. This is slow and fragile: the SSH session drops when the app goes to the background, and I must attach herdr again each time. From the phone I need only a few things: see the agents and their status, read their final answers, send a message (text, omp commands such as `/plan` and skills, images), and type a sudo password into a pane that asks for one. This task adds those functions to Pocket as a separate service.

This changes one decision from the first control-room brief: there, the app was "not a remote terminal". Pocket now gets a narrow agent interface. It is still not a terminal: no free keys, no commands.

## Architecture

```
phone PWA → Tailscale Serve :8443 ─┬─ /           → 127.0.0.1:18476 (Pocket app gateway, unchanged)
                                   └─ /api/agents  → unix socket → pocket-agents (Go, host)
pocket-agents → herdr socket API
              → omp session files (*.jsonl, read only)
              → ~/.local/state/pocket-agents/uploads/ (images)
```

- **Go service `agents/`** in the Pocket repo (beside `tasks/`, same style). One static binary.
- **Runs on the host** as the systemd user unit `pocket-agents.service`, as the owner user. Not in Compose: herdr recreates its socket on restart, so a bind mount of the socket file goes stale, and a mount of herdr's config directory exposes more than needed. The unit file lives in Pocket `scripts/`, like the other Pocket host files.
- **Listens only on a Unix socket**, `~/.local/state/pocket-agents/agents.sock`, directory `0700`, socket `0600`. No TCP port. Reason: Pocket accepts that local processes can forge the owner header on loopback. Here that would give any local user a shell as the owner.
- **Reached by Tailscale Serve** with a path route on `:8443`, so the app uses the same origin. The app gateway, the server, the worker, and PostgreSQL never see prompts, agent output, images, or passwords. Reason: the server parses data from the VPS, which faces the internet. A server compromise must not reach the agents.

## Security rules

Anyone who can send a prompt to an agent can run code as the owner. The service limits everything else.

- Owner check on every request: exactly one `Tailscale-User-Login` header, equal to the owner login (timing-safe compare), as in `app/gateway.mjs`.
- Shared key on every request: `Authorization: Bearer <key>`. The service stores only the SHA-256 hash of the key, in a `0600` file under `~/.config/pocket-agents/`, and compares in constant time. The phone stores the key once in the app's local storage. Reason: Tailscale Serve adds the owner header to every connection from a device of mine, including the VPS and processes on the workstation itself (verified). The key is what only the phone holds. Rotate by writing a new hash and entering the new key on the phone.
- CSRF: the same pattern as the gateway. Each changing route requires its `x-pocket-intent` header and `Content-Type: application/json` (uploads: the image type). No CORS headers; `OPTIONS` gets `405`.
- No free keys, no `pane run`, no `send-keys`, no arbitrary file read. Each endpoint does one fixed operation.
- Each pane ID must be in a fresh herdr listing before any input goes to it.
- Session files: resolve with `realpath`, and read only under omp's sessions directory.
- Send text through the herdr socket, never as a `herdr` CLI argument: arguments are visible in `/proc/<pid>/cmdline`.
- Check herdr's protocol version at start (`herdr status`: private protocol `22` today) and refuse to run on a mismatch.
- Never log request bodies. Never store or return a password.

## API (under `/api/agents`)

| Route | Does |
|---|---|
| `GET /` | Agents from herdr: pane ID, workspace, tab, and pane names, title, status, cwd, session ID, a short preview of the last assistant text, and `password_prompt` |
| `GET /{pane}/messages?before=&limit=` | From the session JSONL: user `text` parts and assistant `text` parts only. No thinking, tool calls, tool results, or custom entries. Read the file incrementally (cache path, inode, size, offset); a partial last line waits for the next read |
| `POST /uploads` | PNG, JPEG, or WebP, magic bytes checked, at most 10 MB. Written with mode `0600`. Files older than 7 days are deleted at start and daily |
| `POST /{pane}/prompt` `{text, upload_ids, session_id}` | Adds `Attached image: <path>` per upload and submits through herdr's agent prompt (bracketed paste, so multi-line works). `409` when the session ID changed (`/new`, resume). herdr's `agent_blocked` goes back to the app as an error |
| `GET /password-prompts` | Panes (agent or not) whose last non-empty line matches `[sudo] password for <user>:` and a few similar prompts. Returns pane, prompt line, and a fingerprint of the visible tail |
| `POST /panes/{pane}/password` `{secret, fingerprint}` | Reads the pane again and sends the secret and Enter only when the same prompt is still there. Otherwise `409`. Reason: after a sudo timeout, the secret would go to a shell and its history |

`omp` `ask` forms stay a keyboard task. A blocked agent shows its status only.

## App

Pocket app (React, `modules/` structure, Zod), three views: the agent list grouped by workspace, with status and a password banner; the conversation, as Markdown, polled every 3 seconds while visible; and the composer, with text, an image picker, and the `409` "session changed" state. Dictation: the phone keyboard's dictation for now. No notifications: ntfy already sends agent notifications, and Telegram stays for alerts.

## Slices

1. Service core, read only: socket client from `herdr api schema`, protocol check, Unix socket server, owner and intent checks, `GET /` and `GET /{pane}/messages`, tests.
2. Prompt and uploads.
3. Password prompts.
4. App views.
5. Shared key: service check, key-hash file, app field to enter the key once, tests.
6. Install, after the tailnet ACL change is applied: unit file in Pocket `scripts/`, Tailscale Serve route `--https=8443 --set-path /api/agents unix:<socket>` (verified: the prefix is stripped), README line "not a remote terminal", a Pocket check for the service, a real run from the phone.

## Done when

- From the phone, I see my agents, read an answer, send a `/plan` message with an image, and answer a sudo prompt.
- A request without the owner header, without the intent header, or from another origin fails. A password sent after the prompt disappears is not typed.
- The server container has no access to the service socket.

## Live state

- Closed: all slices done, reviewed, deployed, and committed. Slices 7–11 came from use: pending sessions, the composer-draft check (slice 9, decided by Ian), and two layout bugs found on the phone. Ian confirmed key, list, status, messages, and scrolling on the phone. Not confirmed from the phone: a `/plan` message with an image, and a sudo prompt answer (both covered by service and browser tests).
