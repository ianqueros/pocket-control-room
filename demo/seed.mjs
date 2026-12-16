// Demo only: posts the results that a remote collector and backup hosts would send, so the
// board shows every check type without SSH access or real backups.
import { createHash } from "node:crypto";

const server = "http://server:8080";
const gateway = "http://app:8080";
const worker = { Authorization: `Bearer ${process.env.POCKET_WORKER_TOKEN}` };
const host = { Authorization: `Bearer ${process.env.DEMO_REPORT_TOKEN}` };
const now = new Date();
const ago = (minutes) => new Date(now.getTime() - minutes * 60_000).toISOString();
const sha = (text) => createHash("sha256").update(text).digest("hex");

async function post(url, headers, body) {
  const response = await fetch(url, {
    method: "POST",
    headers: { ...headers, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok) throw new Error(`${url}: ${response.status} ${await response.text()}`);
}

for (let attempt = 0; ; attempt++) {
  try {
    const ready = await fetch(`${server}/internal/worker/checks`, { headers: worker });
    const app = await fetch(`${gateway}/`);
    if (ready.ok && app.status < 500) break;
  } catch {}
  if (attempt > 120) throw new Error("Pocket did not start");
  await new Promise((resolve) => setTimeout(resolve, 1000));
}

const collectedAt = Math.floor(now.getTime() / 1000) - 20;
await post(`${server}/internal/worker/checks/vps-collector/results`, worker, {
  status: "ok",
  summary: "Collector report from vps",
  duration_ms: 412,
  ran_at: ago(0.3),
  evidence: {
    host: "vps",
    collected_at: collectedAt,
    duration_ms: 388,
    disk: { "/": { total_bytes: 80e9, used_bytes: 31.2e9, used_percent: 39 } },
    memory: { total_bytes: 8e9, available_bytes: 5.1e9, used_percent: 36.3 },
    load: { load1: 0.31, load5: 0.27, load15: 0.22, cpus: 4 },
    ssh: {
      accepted: [{ user: "operator", time: collectedAt - 3600, method: "publickey", from: "100.64.0.7" }],
      accepted_total: 1,
      failed_total: 37,
      failed_top_sources: [{ from: "192.0.2.5", count: 21 }],
    },
    users: { login_users: [{ name: "operator" }], authorized_keys: { operator: ["SHA256:demo-operator-key"] } },
    listening: { sockets: ["tcp 0.0.0.0:22", "tcp 0.0.0.0:443", "tcp 127.0.0.1:5432", "tcp 0.0.0.0:9000"] },
    firewall: { public_ingress_loaded: true, rule_lines: 24, error: null },
    scheduled_jobs: {
      failed: [],
      schedules: [
        { id: "nightly-invoices", kind: "RENEW", name: "Nightly invoices", frequency: "DAILY", starts_at: ago(60 * 24 * 30), last_run_at: ago(60 * 5), last_status: "DONE" },
      ],
      now: now.toISOString(),
    },
  },
});

const report = (minutes, status, summary, evidence) => ({
  status,
  summary,
  started_at: ago(minutes + 4),
  ended_at: ago(minutes),
  evidence,
});
await post(`${gateway}/api/reports/homelab-backup`, host,
  report(90, "ok", "Backup finished", { snapshot: "4f2a91c0", bytes_added: 734003200 }));
await post(`${gateway}/api/reports/homelab-archive-backup`, host,
  report(60, "warn", "Archive disk not mounted; skipped", { mounted: false }));
const file = (text) => ({ sha256: sha(text), size: text.length, mode: "0644", owner: 0, mtime: collectedAt - 86400 });
await post(`${gateway}/api/reports/homelab-deployed-files`, host,
  report(1, "ok", "Deployed files hashed", {
    files: {
      "/etc/nginx/conf.d/pocket.conf": file("listen 443 ssl;\n"),
      "~owner/.config/example/settings.json": file('{"theme":"light"}\n'),
    },
  }));
console.log("Demo data seeded");
