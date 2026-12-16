import type { Remote } from "../../core/remote";
import { DateTime } from "../../shared/components/DateTime";

export function TaskAvailability({
  remote,
  document = false,
}: {
  remote: Remote<unknown>;
  document?: boolean;
}) {
  if (remote.phase === "available") return null;
  if (remote.phase === "checking") {
    return remote.snapshot ? (
      <p className="text-sm text-muted-foreground">
        Refreshing… Showing last good data from <DateTime value={remote.snapshot.at} />.
      </p>
    ) : (
      <p role="status" className="text-sm text-muted-foreground">
        {document ? "Loading task…" : "Loading tasks…"}
      </p>
    );
  }

  let message = "Tasks service unavailable.";
  if (remote.phase === "rejected") {
    if (remote.status === 401 || remote.status === 403) message = "Access denied.";
    if (document && remote.status === 404) message = "Task or document not found.";
    if (document && remote.status === 409) message = "Task exists in more than one folder.";
  }
  return (
    <div role="status" className="panel border-l-2 border-l-destructive px-4 py-3 text-sm">
      <p>
        {message}
        {remote.snapshot && " Showing last good data."}
      </p>
      {remote.snapshot && (
        <p className="mt-1 text-muted-foreground">
          Last good: <DateTime value={remote.snapshot.at} />
        </p>
      )}
    </div>
  );
}
