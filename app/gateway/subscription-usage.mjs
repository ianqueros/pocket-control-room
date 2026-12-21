import { join } from "node:path";
import { openAsset } from "./runtime-files.mjs";

/** @import { Incoming, Reply } from "./http.mjs" */

const plans = new Set([
  "free",
  "go",
  "plus",
  "pro",
  "max",
  "max_5x",
  "max_20x",
  "team",
  "business",
  "enterprise",
  "edu",
]);

/** @param {unknown} value */
function timestamp(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
}

/** @param {unknown} value */
function count(value) {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** @param {string} directory */
async function readSnapshot(directory) {
  const opened = await openAsset(join(directory, "snapshot.json"), 16 * 1024).catch((error) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (opened === null) return { reports: [] };
  if (!opened) throw new Error("Invalid subscription usage file");
  const { file, size } = opened;
  try {
    const { buffer, bytesRead } = await file.read(Buffer.alloc(size), 0, size, 0);
    const raw = JSON.parse(buffer.toString("utf8", 0, bytesRead));
    if (!Array.isArray(raw?.reports)) throw new Error("Invalid subscription usage snapshot");
    const reports = [];
    // Rebuild the response here too: an accidentally mounted raw report must never go over HTTP.
    for (const report of raw.reports) {
      if (
        (report?.provider !== "anthropic" && report?.provider !== "openai-codex") ||
        !timestamp(report.fetchedAt) ||
        !Array.isArray(report.windows)
      )
        continue;
      const windows = [];
      for (const id of ["5h", "7d"]) {
        for (const window of report.windows) {
          if (
            window?.id !== id ||
            typeof window.usedPercent !== "number" ||
            !(window.usedPercent >= 0 && window.usedPercent <= 100)
          )
            continue;
          windows.push({
            id,
            usedPercent: window.usedPercent,
            resetsAt: timestamp(window.resetsAt) ? window.resetsAt : null,
          });
          break;
        }
      }
      if (windows.length)
        reports.push({
          provider: report.provider,
          fetchedAt: report.fetchedAt,
          plan: plans.has(report.plan) ? report.plan : null,
          savedResets: count(report.savedResets) ? report.savedResets : null,
          windows,
        });
    }
    if (!reports.length) throw new Error("No valid subscription usage reports");
    return { reports };
  } finally {
    await file.close();
  }
}

/** @param {Incoming} req @param {Reply} res @param {string | undefined} directory */
export async function serveSubscriptionUsage(req, res, directory) {
  if (!directory) return res.writeHead(204).end();
  const snapshot = await readSnapshot(directory);
  res.writeHead(200, { "Content-Type": "application/json" });
  return res.end(req.method === "HEAD" ? undefined : JSON.stringify(snapshot));
}
