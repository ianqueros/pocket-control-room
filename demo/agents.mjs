// Demo only: stands in for the pocket-agents host service, which in production reads omp
// sessions through Herdr on the workstation. It serves the same API with fixed sample agents.
// Messages sent here stay in memory and reach no agent; any Agents key is accepted.
import { randomBytes } from "node:crypto";
import { createServer } from "node:http";

const minutes = (n) => new Date(Date.now() - n * 60_000).toISOString();
let nextId = 1;
const message = (role, ago, text) => ({ id: `m${nextId++}`, role, timestamp: minutes(ago), text });

const agents = [
  {
    pane_id: "w1:p1",
    workspace_id: "w1",
    workspace: "pocket",
    tab_id: "w1:t1",
    tab: "export-history",
    name: "export-history",
    title: "Export check history as CSV",
    status: "working",
    cwd: "/home/owner/code/pocket",
    session_id: "demo-session-export",
    preview: "Server tests pass; adding the download button next.",
    password_prompt: false,
    draft_check: true,
    messages: [
      message("user", 42, "Read `tasks/doing/export-check-history.md` and implement it. Stop before committing."),
      message("assistant", 31, [
        "Plan:",
        "",
        "1. `GET /api/checks/{id}/history.csv`, owner-only, streamed, last 30 days.",
        "2. Real PostgreSQL test with 10 000 results; assert the memory stays flat.",
        "3. A **Download CSV** button on the check page.",
        "",
        "No new dependency: the standard `csv` module is enough.",
      ].join("\n")),
      message("user", 12, "Good. Keep the column order stable; I'll import it in a spreadsheet."),
      message("assistant", 3, [
        "Server part done.",
        "",
        "| Check | Result |",
        "| --- | --- |",
        "| `uv run --locked pytest -q` | 52 passed |",
        "| `uv run --locked mypy src alembic tests` | no issues |",
        "",
        "Columns: `ran_at, status, duration_ms, summary`. Adding the download button next.",
      ].join("\n")),
    ],
  },
  {
    pane_id: "w1:p2",
    workspace_id: "w1",
    workspace: "pocket",
    tab_id: "w1:t2",
    tab: "review",
    name: "review",
    title: "Review the alert policy",
    status: "done",
    cwd: "/home/owner/code/pocket",
    session_id: "demo-session-review",
    preview: "Accepted: suites re-run and green, one finding fixed.",
    password_prompt: false,
    draft_check: true,
    messages: [
      message("user", 95, "Review `tasks/doing/alert-policy-result.md` against its brief. Re-run the suites yourself."),
      message("assistant", 70, [
        "Re-ran worker, tasks, server (40), Vitest (23) and Playwright (17): all pass.",
        "",
        "Checked the deviations: two existing tests still expected immediate recovery; the result says why they changed, and the new assertions check the delay instead of dropping it.",
        "",
        "**Accepted.** Ready to commit and deploy.",
      ].join("\n")),
    ],
  },
  {
    pane_id: "w2:p1",
    workspace_id: "w2",
    workspace: "homelab",
    tab_id: "w2:t1",
    tab: "backups",
    name: "backups",
    title: "Check the archive disk",
    status: "idle",
    cwd: "/home/owner/homelab",
    session_id: "demo-session-backups",
    preview: "The archive disk is not mounted; the backup skipped it as designed.",
    password_prompt: false,
    draft_check: false,
    messages: [
      message("user", 200, "Why is the archive backup a warning?"),
      message("assistant", 190, "The archive disk is not mounted, so the job skipped it and reported `warn`, as the backup brief asks. Plug the disk in and the next run clears it."),
    ],
  },
];

const send = (res, status, body) => {
  res.writeHead(status, body === undefined ? {} : { "Content-Type": "application/json" });
  res.end(body === undefined ? undefined : JSON.stringify(body));
};
const publicAgent = ({ messages, ...agent }) => agent;
const findAgent = (pane) => agents.find((agent) => agent.pane_id === decodeURIComponent(pane));

createServer((req, res) => {
  if (!/^Bearer \S+$/.test(req.headers.authorization ?? "")) return send(res, 401, { error: "Agents key required" });
  const { pathname } = new URL(req.url, "http://demo");
  let match;
  if (req.method === "GET" && /^\/api\/agents\/?$/.test(pathname)) {
    return send(res, 200, { agents: agents.map(publicAgent) });
  }
  if (req.method === "GET" && pathname === "/api/agents/password-prompts") {
    return send(res, 200, { prompts: [] });
  }
  if ((match = /^\/api\/agents\/([^/]+)\/messages$/.exec(pathname)) && req.method === "GET") {
    const agent = findAgent(match[1]);
    if (!agent) return send(res, 404, { error: "Not Found" });
    const { session_id, workspace, name, status, draft_check, messages } = agent;
    return send(res, 200, { session_id, workspace, name, status, draft_check, messages });
  }
  if (req.method !== "POST") return send(res, 404, { error: "Not Found" });

  let size = 0;
  const chunks = [];
  req.on("data", (chunk) => {
    size += chunk.length;
    if (size <= 1_000_000) chunks.push(chunk);
  });
  req.on("end", () => {
    if (pathname === "/api/agents/uploads") {
      return send(res, 201, { upload_id: randomBytes(16).toString("hex") });
    }
    if (/^\/api\/agents\/panes\/[^/]+\/password$/.test(pathname)) return send(res, 204);
    const prompt = /^\/api\/agents\/([^/]+)\/prompt$/.exec(pathname);
    const agent = prompt && findAgent(prompt[1]);
    if (!agent) return send(res, 404, { error: "Not Found" });
    let body;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      return send(res, 400, { error: "Invalid JSON" });
    }
    if (body.session_id !== agent.session_id) {
      return send(res, 409, { error: "The agent started a new session", code: "session_changed" });
    }
    agent.messages.push(message("user", 0, String(body.text ?? "")));
    agent.messages.push(
      message("assistant", 0, "Demo stand-in: in a real deployment this message goes to the agent's terminal pane."),
    );
    send(res, 204);
  });
}).listen(8080, "0.0.0.0");
