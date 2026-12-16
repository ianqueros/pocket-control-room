import { Link } from "react-router-dom";
import type { Remote } from "../../core/remote";
import { DateTime } from "../../shared/components/DateTime";
import { Evidence, EvidenceJson } from "../../shared/components/Evidence";
import { checkPath } from "../checks/api";
import { ArrowSlot, ChecksAvailability, StatusBadge, statusRow } from "../checks/CheckStatus";
import type { Alerts, Incident } from "./api";

function IncidentDetails({ incident }: { incident: Incident }) {
  return (
    <>
      <p className="text-sm wrap-anywhere">{incident.last_problem.summary}</p>
      <p className="text-xs text-muted-foreground">
        <span className="capitalize">{incident.severity} severity</span>
        {" · Opened "}
        <DateTime value={incident.opened_at} />
      </p>
      {incident.closed_at && (
        <p className="text-xs text-muted-foreground">
          Closed <DateTime value={incident.closed_at} />
          {incident.quiet_suppressed && " · Quiet hours, no immediate alert"}
        </p>
      )}
    </>
  );
}

export function OpenIncidents({ remote }: { remote: Remote<Alerts> }) {
  const incidents = remote.snapshot?.value.incidents;
  return (
    <section aria-labelledby="open-incidents" className="space-y-3">
      <h2 id="open-incidents" className="section-title text-lg font-semibold">
        Open incidents
      </h2>
      <ChecksAvailability
        remote={remote}
        loading="Loading incidents…"
        unavailable="Alert data unavailable."
      />
      {incidents?.length === 0 && (
        <p className="text-sm text-muted-foreground">No open incidents.</p>
      )}
      {incidents && incidents.length > 0 && (
        <ul className="panel divide-y divide-border">
          {incidents.map((incident) => (
            <li
              key={incident.id}
              className={`${statusRow} grid-cols-[minmax(0,1fr)_auto_auto] py-3`}
            >
              <div className="min-w-0 space-y-1">
                <Link
                  to={checkPath(incident.check_id)}
                  className="font-medium wrap-anywhere text-primary underline underline-offset-4"
                >
                  {incident.check_name}
                </Link>
                <IncidentDetails incident={incident} />
              </div>
              <StatusBadge status={incident.last_problem.status} />
              <ArrowSlot />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function IncidentHistory({ incidents }: { incidents: Incident[] }) {
  return (
    <section aria-labelledby="incident-history" className="space-y-3">
      <h2 id="incident-history" className="section-title text-lg font-semibold">
        Incident history
      </h2>
      {incidents.length === 0 ? (
        <p className="text-sm text-muted-foreground">No incidents yet.</p>
      ) : (
        <ol className="panel divide-y divide-border">
          {incidents.map((incident) => (
            <li key={incident.id} className="space-y-2 px-4 py-3">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4">
                <span className="font-medium">
                  {incident.closed_at
                    ? incident.event_key === null
                      ? "Recovered"
                      : "Closed"
                    : "Open"}
                </span>
                <StatusBadge status={incident.last_problem.status} />
              </div>
              <IncidentDetails incident={incident} />
              <Evidence label="Incident evidence">
                {(
                  [
                    ["First problem", incident.first_problem],
                    ["Last problem", incident.last_problem],
                  ] as const
                ).map(([label, problem]) => (
                  <div key={label} className="space-y-1 pt-2 text-sm">
                    <h3 className="font-medium">{label}</h3>
                    <p className="wrap-anywhere">{problem.summary}</p>
                    <EvidenceJson value={problem.evidence} />
                  </div>
                ))}
              </Evidence>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
