import type { ReactNode } from "react";
import type { Remote } from "../../core/remote";
import { DateTime } from "../../shared/components/DateTime";
import { Icon, type IconName } from "../../shared/components/Icon";
import { cn } from "../../shared/lib/utils";
import type { CheckStatus } from "./api";

export const statuses = {
  ok: { label: "OK", color: "text-ok", icon: "check" },
  warn: { label: "Warning", color: "text-warn", icon: "warning" },
  fail: { label: "Failed", color: "text-fail", icon: "error" },
  stale: { label: "Stale", color: "text-stale", icon: "stale" },
  pending: { label: "Pending", color: "text-pending", icon: "pending" },
  flapping: { label: "Flapping", color: "text-flapping", icon: "flapping" },
  "probe-problem": { label: "Probe problem", color: "text-warn", icon: "offline" },
} satisfies Record<CheckStatus, { label: string; color: string; icon: IconName }>;

/**
 * Rows whose status badge sits in the same column: centered, with the same right edge.
 * Every row ends with an ArrowSlot, empty where the row has no accordion arrow.
 */
export const statusRow = "grid items-center gap-x-3 px-3 sm:px-4";

export function ArrowSlot({ children }: { children?: ReactNode }) {
  return (
    <span aria-hidden="true" className="grid w-5 place-items-center">
      {children}
    </span>
  );
}

export function StatusBadge({ status }: { status: CheckStatus }) {
  const { label, color, icon } = statuses[status];
  return (
    <span
      data-testid="status-badge"
      className={cn(
        "inline-flex items-center gap-1.5 justify-self-end rounded-sm border border-current/35 px-1.5 py-0.5 text-sm font-semibold whitespace-nowrap",
        color,
      )}
    >
      <Icon name={icon} className="text-lg" />
      {label}
    </span>
  );
}

export function PendingDuration({ since, at }: { since: string; at: number }) {
  const minutes = Math.max(0, Math.floor((at - Date.parse(since)) / 60_000));
  return <span className="text-muted-foreground">failing for {minutes} min</span>;
}

export function ChecksAvailability({
  remote,
  loading,
  missing,
  unavailable = "Checks data unavailable.",
}: {
  remote: Remote<unknown>;
  loading: string;
  missing?: string;
  unavailable?: string;
}) {
  if (remote.phase === "available") return null;
  if (remote.phase === "checking") {
    return remote.snapshot ? (
      <p className="text-sm text-muted-foreground">
        Refreshing… Showing data from <DateTime value={remote.snapshot.at} />.
      </p>
    ) : (
      <div role="status" className="space-y-2 text-sm text-muted-foreground">
        <p>{loading}</p>
        <div className="panel skeleton h-12" aria-hidden="true" />
      </div>
    );
  }

  let message = unavailable;
  if (remote.phase === "rejected") {
    if (remote.status === 401 || remote.status === 403) message = "Access denied.";
    if (missing && remote.status === 404) message = missing;
  }
  return (
    <div role="status" className="panel border-l-2 border-l-destructive px-4 py-3 text-sm">
      <p>
        {message}
        {remote.snapshot && " Showing last known data."}
      </p>
      {remote.snapshot && (
        <p className="mt-1 text-muted-foreground">
          Last updated: <DateTime value={remote.snapshot.at} />
        </p>
      )}
    </div>
  );
}
