import type { CheckStatus } from "./api";

export const statusOrder = [
  "ok",
  "warn",
  "fail",
  "stale",
  "pending",
  "flapping",
  "probe-problem",
] as const;

export function emptyStatusCounts(): Record<CheckStatus, number> {
  return { ok: 0, warn: 0, fail: 0, stale: 0, pending: 0, flapping: 0, "probe-problem": 0 };
}

export function countStatuses(
  checks: Iterable<{ status: CheckStatus }>,
  counts = emptyStatusCounts(),
) {
  for (const { status } of checks) counts[status]++;
  return counts;
}
