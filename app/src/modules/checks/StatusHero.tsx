import { useEffect, useState } from "react";
import type { Remote } from "../../core/remote";
import { DateTime } from "../../shared/components/DateTime";
import { Icon } from "../../shared/components/Icon";
import { cn } from "../../shared/lib/utils";
import type { ChecksSnapshot } from "./api";
import { statuses } from "./CheckStatus";
import { countStatuses, emptyStatusCounts, statusOrder } from "./status-counts";

function UpdatedAge({ at }: { at: number }) {
  const [now, setNow] = useState(at);
  useEffect(() => {
    const tick = () => setNow(Date.now());
    tick();
    const timer = window.setInterval(tick, 1_000);
    return () => window.clearInterval(timer);
  }, [at]);
  return <DateTime value={at} now={now} />;
}

export function StatusHero({ remote }: { remote: Remote<ChecksSnapshot> }) {
  const { snapshot, phase } = remote;
  const offline = phase === "unavailable";
  const loading = phase === "checking" && snapshot === null;
  const status = snapshot?.value.status;
  const overall = status == null ? null : statuses[status];
  const display = offline
    ? ({ label: "Offline", icon: "offline", color: "text-stale" } as const)
    : (overall ??
      ({
        label: phase === "rejected" ? "Unavailable" : loading ? "Checking" : "No checks",
        icon: "pulse",
        color: "text-muted-foreground",
      } as const));
  const counts = emptyStatusCounts();
  if (snapshot) for (const group of snapshot.value.groups) countStatuses(group.checks, counts);

  return (
    <section aria-labelledby="overall-status" className="panel status-hero space-y-4 p-4 sm:p-6">
      <div className="flex items-center gap-4">
        <span
          className={cn(
            "grid size-14 shrink-0 place-items-center rounded-md bg-muted text-[2rem]",
            display.color,
          )}
        >
          <Icon name={display.icon} />
        </span>
        <div className="min-w-0">
          <h2 id="overall-status" className="text-sm font-medium text-muted-foreground">
            Overall status
          </h2>
          <p
            role="status"
            className={cn("text-3xl leading-tight font-semibold tracking-tight", display.color)}
          >
            {display.label}
          </p>
        </div>
        {snapshot && (
          <p className="ml-auto text-right text-xs text-muted-foreground" data-testid="board-age">
            {phase === "checking" ? "Refreshing" : "Updated"}
            <br />
            <UpdatedAge at={snapshot.at} />
          </p>
        )}
      </div>
      {offline && (
        <p className="text-sm text-muted-foreground">
          Checks API unavailable.{" "}
          {snapshot ? "Showing last known data." : "Pull down or reload to try again."}
        </p>
      )}
      {phase === "rejected" && (
        <p className="text-sm text-muted-foreground">
          {remote.status === 401 || remote.status === 403
            ? "Access denied."
            : "Checks data unavailable."}
        </p>
      )}
      {loading && <div className="skeleton h-11 rounded-md" aria-hidden="true" />}
      {snapshot && overall && (
        <ul
          aria-label={offline ? "Last known check counts" : "Check counts"}
          className="grid grid-cols-2 gap-2 sm:grid-cols-3"
        >
          {statusOrder
            .filter((item) => item !== "probe-problem" || counts[item] > 0)
            .map((item) => (
              <li
                key={item}
                className={cn(
                  "flex items-center gap-1.5 rounded-md bg-muted px-2.5 py-2 text-sm",
                  statuses[item].color,
                )}
              >
                <Icon name={statuses[item].icon} className="text-lg" />
                <span className="font-semibold tabular-nums">{counts[item]}</span>
                <span>{statuses[item].label}</span>
              </li>
            ))}
        </ul>
      )}
    </section>
  );
}
