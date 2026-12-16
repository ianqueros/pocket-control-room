import type { Remote } from "../../core/remote";
import { DateTime } from "../../shared/components/DateTime";
import { Icon, type IconName } from "../../shared/components/Icon";
import { cn } from "../../shared/lib/utils";
import type { HealthState } from "./health";

type Availability = "available" | "checking" | "unavailable";

const labels: Record<Availability, string> = {
  available: "Available",
  checking: "Checking",
  unavailable: "Unavailable",
};

const indicators = {
  available: { color: "text-ok", icon: "check" },
  checking: { color: "text-muted-foreground", icon: "stale" },
  unavailable: { color: "text-fail", icon: "offline" },
} satisfies Record<Availability, { color: string; icon: IconName }>;

function ServiceStatus({
  name,
  state,
  lastGoodAt,
}: {
  name: string;
  state: Availability;
  lastGoodAt: number | null;
}) {
  return (
    <li className="grid grid-cols-[minmax(0,1fr)_auto] items-baseline gap-x-3 gap-y-1 px-4 py-3">
      <span className="font-medium">{name}</span>
      <span
        className={cn(
          "inline-flex items-center gap-2 text-sm font-semibold",
          indicators[state].color,
        )}
      >
        <Icon name={indicators[state].icon} className="text-lg" />
        {labels[state]}
      </span>
      {lastGoodAt !== null && (
        <p className="col-span-full text-xs leading-relaxed text-muted-foreground">
          Last good: <DateTime value={lastGoodAt} />
        </p>
      )}
    </li>
  );
}

export function SystemStatus({ health, tasks }: { health: HealthState; tasks: Remote<unknown> }) {
  const { probe, databaseLastGoodAt } = health;
  const server = probe.phase === "rejected" ? "unavailable" : probe.phase;
  const database = probe.phase === "available" ? probe.snapshot.value.database : server;
  return (
    <section aria-labelledby="system-status" className="space-y-3">
      <h2 id="system-status" className="section-title text-lg font-semibold">
        System status
      </h2>
      <ul className="panel divide-y divide-border" aria-label="Service availability">
        <ServiceStatus name="Server" state={server} lastGoodAt={probe.snapshot?.at ?? null} />
        <ServiceStatus name="Database" state={database} lastGoodAt={databaseLastGoodAt} />
        <ServiceStatus
          name="Tasks service"
          state={tasks.phase === "rejected" ? "unavailable" : tasks.phase}
          lastGoodAt={tasks.snapshot?.at ?? null}
        />
      </ul>
    </section>
  );
}
