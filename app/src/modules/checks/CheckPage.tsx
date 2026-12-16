import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useParams } from "react-router-dom";
import { ApiError } from "../../core/api";
import { useRemote } from "../../core/use-refresh";
import { DateTime } from "../../shared/components/DateTime";
import { Evidence, EvidenceJson } from "../../shared/components/Evidence";
import { Icon } from "../../shared/components/Icon";
import { Button } from "../../shared/components/ui/button";
import { cn } from "../../shared/lib/utils";
import { IncidentHistory } from "../alerts/Incidents";
import {
  acceptBaseline,
  checkPath,
  getCheck,
  HISTORY_PAGE_SIZE,
  type BaselineCandidate,
  type CheckDefinition,
  type CheckRun,
} from "./api";
import { ChecksAvailability, PendingDuration, StatusBadge, statuses } from "./CheckStatus";

function DefinitionField({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-sm text-muted-foreground">{label}</dt>
      <dd className="mt-0.5 wrap-anywhere">{children}</dd>
    </div>
  );
}

function Definition({ definition }: { definition: CheckDefinition }) {
  return (
    <section aria-labelledby="check-definition" className="space-y-3">
      <h2 id="check-definition" className="section-title text-lg font-semibold">
        Definition
      </h2>
      <dl className="panel grid gap-x-6 gap-y-3 px-4 py-3 sm:grid-cols-2">
        <DefinitionField label="ID">
          <code>{definition.id}</code>
        </DefinitionField>
        <DefinitionField label="Group">{definition.group}</DefinitionField>
        <DefinitionField label="Type">{definition.type.toUpperCase()}</DefinitionField>
        {definition.type === "worker" ? (
          <DefinitionField label="Silence threshold">
            {Math.max(300, 3 * definition.interval_seconds)} s
          </DefinitionField>
        ) : definition.type === "report" ? (
          <>
            <DefinitionField label="Reporter">{definition.report_host}</DefinitionField>
            <DefinitionField label="Schedule">{definition.report_schedule}</DefinitionField>
            <DefinitionField label="Grace period">
              {definition.report_grace_seconds} s
            </DefinitionField>
            {definition.report_max_age_seconds != null && (
              <DefinitionField label="Maximum report age">
                {definition.report_max_age_seconds} s
              </DefinitionField>
            )}
          </>
        ) : (
          <>
            <DefinitionField label="Target">
              {definition.type === "collector-rule" ? (
                <Link
                  to={checkPath(definition.target)}
                  className="text-primary underline underline-offset-4"
                >
                  <code>{definition.target}</code>
                </Link>
              ) : (
                <code>{definition.target}</code>
              )}
            </DefinitionField>
            {definition.type === "canary" && definition.alternate_targets && (
              <DefinitionField label="Other targets">
                <ul>
                  {definition.alternate_targets.map((target) => (
                    <li key={target}>
                      <code>{target}</code>
                    </li>
                  ))}
                </ul>
              </DefinitionField>
            )}
            <DefinitionField label="Interval">{definition.interval_seconds} s</DefinitionField>
            <DefinitionField label="Timeout">{definition.timeout_seconds} s</DefinitionField>
            <DefinitionField label="Consecutive failures before failing">
              {definition.failures_to_fail}
            </DefinitionField>
            {definition.failure_duration_seconds != null && (
              <DefinitionField label="Minimum failure duration override">
                {definition.failure_duration_seconds} s
              </DefinitionField>
            )}
          </>
        )}
        <DefinitionField label="Severity">
          <span className="capitalize">{definition.severity}</span>
        </DefinitionField>
        {definition.type === "http" && (
          <>
            <DefinitionField label="Expected status codes">
              {definition.expected_statuses.join(", ")}
            </DefinitionField>
            {definition.expected_text !== null && (
              <DefinitionField label="Expected response text">
                <code>{JSON.stringify(definition.expected_text)}</code>
              </DefinitionField>
            )}
            {definition.expected_json !== null && (
              <DefinitionField label="Expected JSON">
                <code>
                  {JSON.stringify(definition.expected_json.path)} ={" "}
                  {JSON.stringify(definition.expected_json.value)}
                </code>
              </DefinitionField>
            )}
            {definition.expected_json_array && (
              <DefinitionField label="Expected response body">Nonempty JSON array</DefinitionField>
            )}
          </>
        )}
      </dl>
    </section>
  );
}

const baselineMessages = {
  accepting: "Accepting baseline…",
  accepted: "Baseline accepted.",
  changed: "Baseline candidate changed. Review the latest changes before accepting.",
  unavailable: "Could not confirm baseline acceptance. Pull down to refresh or try again.",
};

function BaselinePanel({
  candidate,
  state,
  onAccept,
}: {
  candidate: BaselineCandidate | null | undefined;
  state: keyof typeof baselineMessages | null;
  onAccept: (revision: string) => void;
}) {
  if (!candidate && !state) return null;

  return (
    <section aria-labelledby="baseline-candidate" className="space-y-3">
      <h2 id="baseline-candidate" className="section-title text-lg font-semibold">
        Baseline candidate
      </h2>
      {candidate && (
        <div key={candidate.revision} className="panel space-y-3 px-4 py-3">
          <dl className="space-y-3">
            {candidate.new_users.length > 0 && (
              <DefinitionField label="New users">
                <ul className="text-sm">
                  {candidate.new_users.map((user) => (
                    <li key={user}>
                      <code>{user}</code>
                    </li>
                  ))}
                </ul>
              </DefinitionField>
            )}
            {candidate.new_keys.length > 0 && (
              <DefinitionField label="New SSH keys">
                <ul className="text-sm">
                  {candidate.new_keys.map(({ user, fingerprint }) => (
                    <li key={`${user}:${fingerprint}`}>
                      <code>{user}</code>: <code>{fingerprint}</code>
                    </li>
                  ))}
                </ul>
              </DefinitionField>
            )}
          </dl>
          <Button
            type="button"
            disabled={state === "accepting"}
            onClick={() => onAccept(candidate.revision)}
          >
            Accept baseline
          </Button>
        </div>
      )}
      <div role="status" className="text-sm">
        {state && baselineMessages[state]}
      </div>
    </section>
  );
}

const RECENT_RUNS = 8;
type RunStatus = Pick<CheckRun, "status" | "ran_at">;

function RecentRuns({ runs, isReport }: { runs: RunStatus[]; isReport: boolean }) {
  if (runs.length === 0) return null;
  const label = isReport ? "Recent reports" : "Recent runs";
  return (
    <section aria-labelledby="recent-runs" className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3">
        <h2 id="recent-runs" className="section-title text-lg font-semibold">
          {label}
        </h2>
        <p className="text-xs text-muted-foreground">Newest first</p>
      </div>
      <ol aria-label={`${label}, newest first`} className="grid grid-cols-4 gap-1.5 sm:grid-cols-8">
        {runs.slice(0, RECENT_RUNS).map(({ status, ran_at }) => (
          <li
            key={ran_at}
            className={cn(
              "flex min-w-0 flex-col items-center gap-0.5 rounded-md border-t-2 border-current bg-muted px-1 py-1.5 text-center text-xs font-medium",
              statuses[status].color,
            )}
          >
            <Icon name={statuses[status].icon} className="text-lg" />
            {statuses[status].label}
          </li>
        ))}
      </ol>
    </section>
  );
}

function Run({ run }: { run: CheckRun }) {
  return (
    <li className="space-y-2 px-4 py-3">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <span className="text-sm">
          {run.started_at && "Ended: "}
          <DateTime value={run.ran_at} />
        </span>
        <StatusBadge status={run.status} />
      </div>
      {run.summary && <p className="text-sm wrap-anywhere">{run.summary}</p>}
      <p className="flex flex-wrap items-baseline gap-x-4 gap-y-1 text-sm text-muted-foreground">
        {run.started_at && (
          <span>
            Started: <DateTime value={run.started_at} />
          </span>
        )}
        <span>Duration: {run.duration_ms} ms</span>
        {run.status !== "probe-problem" && run.status !== run.probe_status && (
          <span>
            Probe result: <StatusBadge status={run.probe_status} />
          </span>
        )}
      </p>
      <Evidence>
        <EvidenceJson value={run.evidence} />
      </Evidence>
    </li>
  );
}

function CheckDetails({ id, refreshKey }: { id: string; refreshKey: number }) {
  const [cursors, setCursors] = useState<string[]>([]);
  const [lastRecent, setLastRecent] = useState<RunStatus[]>([]);
  const [baselineRefresh, setBaselineRefresh] = useState(0);
  const [baselineState, setBaselineState] = useState<keyof typeof baselineMessages | null>(null);
  const activeBaseline = useRef<AbortController | null>(null);
  useEffect(() => () => activeBaseline.current?.abort(), []);
  const before = cursors.at(-1);
  const historyHeading = useRef<HTMLHeadingElement>(null);
  const load = useCallback(
    async (signal: AbortSignal) => ({
      before,
      baselineRefresh,
      detail: await getCheck(id, signal, before),
    }),
    [id, before, baselineRefresh],
  );
  const remote = useRemote(load, refreshKey);
  const { snapshot: response } = remote;
  const snapshot = response?.value;
  const detail = snapshot?.detail;
  const isReport = detail?.definition.type === "report";
  const emptyHistory = isReport ? "No reports yet." : "No runs yet.";
  const candidate =
    snapshot?.baselineRefresh === baselineRefresh ? snapshot.detail.baseline_candidate : null;
  const history = snapshot?.before === before ? detail?.history : undefined;
  const hasMore = history !== undefined && history.length > HISTORY_PAGE_SIZE;
  const olderCursor = hasMore ? history[HISTORY_PAGE_SIZE - 1]?.ran_at : undefined;

  async function accept(revision: string) {
    if (activeBaseline.current) return;
    const request = new AbortController();
    activeBaseline.current = request;
    setBaselineState("accepting");
    try {
      await acceptBaseline(
        id,
        revision,
        AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]),
      );
      if (request.signal.aborted) return;
      setBaselineState("accepted");
      setBaselineRefresh((previous) => previous + 1);
    } catch (error) {
      if (request.signal.aborted) return;
      if (error instanceof ApiError && error.status === 409) {
        setBaselineState("changed");
        setBaselineRefresh((previous) => previous + 1);
      } else {
        setBaselineState("unavailable");
      }
    } finally {
      activeBaseline.current = null;
    }
  }

  function movePage(cursor?: string) {
    if (before === undefined && history) {
      setLastRecent(
        history.slice(0, RECENT_RUNS).map(({ status, ran_at }) => ({ status, ran_at })),
      );
    }
    historyHeading.current?.focus();
    setCursors((previous) =>
      cursor === undefined ? previous.slice(0, -1) : [...previous, cursor],
    );
  }

  return (
    <div className="space-y-5">
      <Link
        to="/"
        className="inline-flex min-h-11 items-center gap-2 rounded-md text-sm font-medium text-primary"
      >
        <Icon name="back" className="text-xl" />
        Back to control room
      </Link>
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold tracking-tight wrap-anywhere">
          {detail?.definition.name ?? "Check details"}
        </h1>
        {response && detail && (
          <p role="status" className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
            <span className="text-muted-foreground">Current status</span>
            <StatusBadge status={detail.status} />
            {detail.status === "pending" && detail.pending_since != null && (
              <PendingDuration since={detail.pending_since} at={response.at} />
            )}
            {detail.manifest_available != null && (
              <span className="text-muted-foreground">
                {detail.manifest_available ? "Manifest available" : "Manifest unavailable"}
              </span>
            )}
          </p>
        )}
      </div>
      <ChecksAvailability remote={remote} loading="Loading check…" missing="Check not found." />
      {detail && (
        <RecentRuns
          runs={(before === undefined ? history : undefined) ?? lastRecent}
          isReport={isReport === true}
        />
      )}
      <BaselinePanel
        candidate={candidate}
        state={baselineState}
        onAccept={(revision) => void accept(revision)}
      />
      {detail && (
        <>
          {detail.definition.drift_host != null && (
            <section aria-labelledby="drift-instructions" className="space-y-3">
              <h2 id="drift-instructions" className="section-title text-lg font-semibold">
                How to fix drift
              </h2>
              <p className="panel px-4 py-3 text-sm wrap-anywhere">
                Install the files from Git using{" "}
                <code>hosts/{detail.definition.drift_host}/README.md</code>, or update Git from the
                host. Then rebuild the manifest.
              </p>
            </section>
          )}
          <Definition definition={detail.definition} />
          <IncidentHistory incidents={detail.incidents} />
          <section aria-labelledby="check-history" className="space-y-3">
            <h2
              id="check-history"
              ref={historyHeading}
              tabIndex={-1}
              className="scroll-mt-32 text-lg font-semibold"
            >
              {isReport ? "Report history" : "History"}
            </h2>
            {history === undefined ? (
              <p role="status" className="text-sm text-muted-foreground">
                {remote.phase === "unavailable"
                  ? "Could not load this page of history."
                  : "Loading history…"}
              </p>
            ) : history.length === 0 ? (
              <p className="text-sm text-muted-foreground">
                {before === undefined ? emptyHistory : "No older runs."}
              </p>
            ) : (
              <ol
                aria-label={isReport ? "Reports, newest first" : "Check runs, newest first"}
                className="panel divide-y divide-border"
              >
                {(hasMore ? history.slice(0, HISTORY_PAGE_SIZE) : history).map((run) => (
                  <Run key={run.ran_at} run={run} />
                ))}
              </ol>
            )}
            {(before !== undefined || olderCursor !== undefined) && (
              <div className="flex flex-wrap gap-2">
                {before !== undefined && <Button onClick={() => movePage()}>Newer runs</Button>}
                {olderCursor !== undefined && (
                  <Button onClick={() => movePage(olderCursor)}>Older runs</Button>
                )}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}

export function CheckPage({ refreshKey }: { refreshKey: number }) {
  const { id } = useParams();
  return id ? (
    <CheckDetails key={id} id={id} refreshKey={refreshKey} />
  ) : (
    <h1 className="text-2xl font-semibold">Check not found.</h1>
  );
}
