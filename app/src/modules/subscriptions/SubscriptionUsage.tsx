import { useEffect, useState } from "react";
import { useRemote } from "../../core/use-refresh";
import { DateTime } from "../../shared/components/DateTime";
import { cn } from "../../shared/lib/utils";
import { getSubscriptionUsage, type UsageReport } from "./api";

const providers = { anthropic: "Claude", "openai-codex": "Codex" };
const plans: Record<string, string> = {
  free: "Free",
  go: "Go",
  plus: "Plus",
  pro: "Pro",
  max: "Max",
  max_5x: "Max 5×",
  max_20x: "Max 20×",
  team: "Team",
  business: "Business",
  enterprise: "Enterprise",
  edu: "Edu",
};
const windowNames = { "5h": "5-hour", "7d": "7-day" };
const staleAfter = 15 * 60_000;

function resetLabel(resetsAt: number | null, now: number) {
  if (resetsAt === null) return "Reset time unavailable";
  const remaining = resetsAt - now;
  if (remaining <= 0) return "Reset time passed";
  const minutes = Math.ceil(remaining / 60_000);
  if (minutes < 60) return `Resets in ${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Resets in ${hours}h ${minutes % 60}m`;
  return `Resets in ${Math.floor(hours / 24)}d ${hours % 24}h`;
}

function UsageWindow({
  window,
  now,
  stale,
}: {
  window: UsageReport["windows"][number];
  now: number;
  stale: boolean;
}) {
  const { id, usedPercent, resetsAt } = window;
  const label = windowNames[id];
  const level =
    stale || (resetsAt !== null && resetsAt <= now)
      ? { name: "Stale", color: "text-stale" }
      : usedPercent >= 90
        ? { name: "Critical", color: "text-fail" }
        : usedPercent >= 70
          ? { name: "Warning", color: "text-warn" }
          : { name: "Normal", color: "text-ok" };
  return (
    <li className="space-y-1.5">
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <span className="font-medium">{label}</span>
        <span className={cn("font-semibold tabular-nums", level.color)}>
          {Math.floor(usedPercent)}% used
        </span>
      </div>
      <progress
        aria-label={`${label} usage`}
        max={100}
        value={usedPercent}
        className={cn(
          "usage-meter block h-2 w-full appearance-none overflow-hidden rounded-lg bg-muted",
          level.color,
        )}
      />
      <div className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs">
        <span className="text-muted-foreground">{resetLabel(resetsAt, now)}</span>
        <span className={level.color}>{level.name}</span>
      </div>
    </li>
  );
}

function UsageCards({ reports, unavailable }: { reports: UsageReport[]; unavailable: boolean }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <div className="grid gap-2.5 sm:grid-cols-2">
      {reports.map((report, index) => {
        const stale = unavailable || now - report.fetchedAt >= staleAfter;
        const title = providers[report.provider];
        const plan = report.plan === null ? "Plan not reported" : plans[report.plan];
        return (
          <article
            key={`${report.provider}:${index}`}
            aria-label={title}
            className="panel min-w-0 space-y-4 p-4"
          >
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div>
                <h3 className="font-semibold">{title}</h3>
                <p className="text-xs text-muted-foreground">{plan}</p>
              </div>
              {stale && (
                <span className="rounded-md border border-stale px-2 py-0.5 text-xs font-semibold text-stale">
                  Stale data
                </span>
              )}
            </div>
            <ul className="space-y-3">
              {report.windows.map((window) => (
                <UsageWindow key={window.id} window={window} now={now} stale={stale} />
              ))}
            </ul>
            <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 border-t border-border pt-3 text-xs text-muted-foreground">
              <p>
                Saved resets:{" "}
                <span className="font-medium text-foreground">
                  {report.savedResets ?? "Not reported"}
                </span>
              </p>
              <p>
                Fetched <DateTime value={report.fetchedAt} now={now} />
              </p>
            </div>
          </article>
        );
      })}
    </div>
  );
}

export function SubscriptionUsage({ refreshKey }: { refreshKey: number }) {
  const { snapshot, phase } = useRemote(getSubscriptionUsage, refreshKey);
  if (snapshot?.value == null) {
    if (snapshot !== null || phase === "checking") return null;
  }
  const reports = snapshot?.value?.reports;
  return (
    <section aria-labelledby="subscription-usage" className="space-y-2.5">
      <h2 id="subscription-usage" className="section-title text-lg font-semibold">
        Subscription usage
      </h2>
      {reports?.length ? (
        <UsageCards reports={reports} unavailable={phase === "unavailable"} />
      ) : (
        <p className="panel px-4 py-3 text-sm text-muted-foreground">
          {phase === "unavailable" || phase === "rejected"
            ? "Subscription usage unavailable."
            : "Waiting for the first usage snapshot."}
        </p>
      )}
    </section>
  );
}
