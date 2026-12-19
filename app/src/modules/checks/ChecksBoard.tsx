import { useEffect, useId, useState } from "react";
import { Link } from "react-router-dom";
import { z } from "zod";
import type { Remote } from "../../core/remote";
import { DateTime } from "../../shared/components/DateTime";
import { Icon } from "../../shared/components/Icon";
import { Button } from "../../shared/components/ui/button";
import { readPreference, writePreference } from "../../shared/lib/preferences";
import { cn } from "../../shared/lib/utils";
import { checkPath, type CheckGroup, type ChecksSnapshot, type CheckStatus } from "./api";
import { ArrowSlot, PendingDuration, StatusBadge, statusRow } from "./CheckStatus";
import { GroupIcon } from "./GroupIcon";
import { discardChangedPreferences, isGroupOpen, type GroupPreferences } from "./group-preferences";
import { countStatuses, statusOrder } from "./status-counts";

const groupPreferenceKey = "pocket.groups";
const problemsPreferenceKey = "pocket.problems-only";
const preferenceSchema = z.record(
  z.string(),
  z.object({ status: z.enum(statusOrder), open: z.boolean() }),
);
const countLabels = {
  ok: "OK",
  warn: "warn",
  fail: "failed",
  stale: "stale",
  pending: "pending",
  flapping: "flapping",
  "probe-problem": "probe problem",
} satisfies Record<CheckStatus, string>;

function Group({
  group,
  image,
  at,
  open,
  onToggle,
}: {
  group: CheckGroup;
  image?: string;
  at: number;
  open: boolean;
  onToggle: () => void;
}) {
  const headingId = useId();
  const listId = useId();
  const counts = countStatuses(group.checks);
  return (
    <section aria-labelledby={headingId} className="panel">
      <h3>
        <button
          type="button"
          aria-expanded={open}
          aria-controls={listId}
          onClick={onToggle}
          className={cn(
            statusRow,
            "min-h-12 w-full grid-cols-[auto_minmax(0,1fr)_auto_auto] rounded-md py-2.5 text-start hover:bg-muted",
          )}
        >
          <GroupIcon key={image} name={group.name} image={image} />
          <span className="min-w-0">
            <span id={headingId} className="block font-semibold wrap-anywhere">
              {group.name}
            </span>
            <span className="block text-xs text-muted-foreground">
              {statusOrder
                .filter((status) => counts[status] > 0)
                .map((status) => `${counts[status]} ${countLabels[status]}`)
                .join(" · ")}
            </span>
            {!open && group.checks.some((check) => check.manifest_available === false) && (
              <span className="block text-xs text-muted-foreground">Manifest unavailable</span>
            )}
          </span>
          <StatusBadge status={group.status} />
          <ArrowSlot>
            <Icon
              name="chevron"
              className={cn("text-xl text-muted-foreground", open && "rotate-180")}
            />
          </ArrowSlot>
        </button>
      </h3>
      <ul
        id={listId}
        hidden={!open}
        className="divide-y divide-border border-t border-border"
        aria-label="Checks"
      >
        {open &&
          group.checks.map((check) => (
            <li
              key={check.id}
              className={cn(statusRow, "grid-cols-[minmax(0,1fr)_auto_auto] py-3")}
            >
              <div className="min-w-0 space-y-1">
                <Link
                  to={checkPath(check.id)}
                  className="-my-2 block w-fit py-2 font-medium wrap-anywhere text-primary underline underline-offset-4"
                >
                  {check.name}
                </Link>
                {check.status === "pending" && check.pending_since != null && (
                  <p className="text-sm">
                    <PendingDuration since={check.pending_since} at={at} />
                  </p>
                )}
                {check.summary && (
                  <p className="text-sm wrap-anywhere text-muted-foreground">{check.summary}</p>
                )}
                {check.manifest_available === false && (
                  <p className="text-sm text-muted-foreground">Manifest unavailable</p>
                )}
                <p className="text-xs text-muted-foreground">
                  {check.last_run_at ? (
                    <>
                      {check.type === "report" ? "Last report" : "Last run"}:{" "}
                      <DateTime value={check.last_run_at} />
                    </>
                  ) : check.type === "report" ? (
                    "Never reported"
                  ) : (
                    "Never run"
                  )}
                </p>
                {check.type === "report" && (
                  <>
                    <p className="text-xs text-muted-foreground">
                      Last success:{" "}
                      {check.last_success_at ? (
                        <DateTime value={check.last_success_at} />
                      ) : (
                        "None yet"
                      )}
                    </p>
                    <p className="text-xs wrap-anywhere text-muted-foreground">
                      Last error: {check.last_error ?? "None"}
                    </p>
                  </>
                )}
              </div>
              <StatusBadge status={check.status} />
              <ArrowSlot />
            </li>
          ))}
      </ul>
    </section>
  );
}

export function ChecksBoard({
  remote,
  images,
}: {
  remote: Remote<ChecksSnapshot>;
  images?: ReadonlyMap<string, string>;
}) {
  const { snapshot, phase } = remote;
  const groups = snapshot?.value.groups;
  const loading = phase === "checking" && snapshot === null;
  const [preferences, setPreferences] = useState<GroupPreferences>(
    () => preferenceSchema.safeParse(readPreference(groupPreferenceKey)).data ?? {},
  );
  const [problemsOnly, setProblemsOnly] = useState(
    () => readPreference(problemsPreferenceKey) === true,
  );

  useEffect(() => {
    if (groups) setPreferences((previous) => discardChangedPreferences(groups, previous));
  }, [groups]);
  useEffect(() => writePreference(groupPreferenceKey, preferences), [preferences]);
  const visible = problemsOnly
    ? groups?.filter(({ status }) => status !== "ok" && status !== "pending")
    : groups;

  return (
    <section aria-labelledby="checks-heading" className="space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <h2 id="checks-heading" className="section-title text-lg font-semibold">
          Checks
        </h2>
        <Button
          aria-pressed={problemsOnly}
          className="aria-pressed:border-secondary aria-pressed:bg-muted aria-pressed:text-secondary"
          onClick={() => {
            writePreference(problemsPreferenceKey, !problemsOnly);
            setProblemsOnly(!problemsOnly);
          }}
        >
          Problems only
        </Button>
      </div>
      {loading && (
        <div aria-hidden="true" className="space-y-2.5">
          <div className="panel skeleton h-14" />
          <div className="panel skeleton h-14" />
        </div>
      )}
      {visible?.length === 0 && (
        <p className="panel px-4 py-3 text-sm text-muted-foreground">
          {groups?.length === 0 ? "No checks configured." : "No problems to show."}
        </p>
      )}
      {snapshot &&
        visible?.map((group) => (
          <Group
            key={group.name}
            group={group}
            image={images?.get(group.name)}
            at={snapshot.at}
            open={isGroupOpen(group, preferences)}
            onToggle={() =>
              setPreferences((previous) => ({
                ...previous,
                [group.name]: { status: group.status, open: !isGroupOpen(group, previous) },
              }))
            }
          />
        ))}
    </section>
  );
}
