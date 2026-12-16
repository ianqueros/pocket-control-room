import { useEffect, useRef, useState } from "react";
import type { Remote } from "../../core/remote";
import { DateTime } from "../../shared/components/DateTime";
import { Button } from "../../shared/components/ui/button";
import { channelName, sendTestAlert, type Alerts, type AlertTestResults } from "./api";

type TestState =
  | { phase: "idle" | "sending" | "unavailable" }
  | { phase: "result"; results: AlertTestResults };

export function AlertChannels({
  remote,
  onTestFinished,
}: {
  remote: Remote<Alerts>;
  onTestFinished: () => void;
}) {
  const [test, setTest] = useState<TestState>({ phase: "idle" });
  const active = useRef<AbortController | null>(null);
  useEffect(() => () => active.current?.abort(), []);

  async function testChannels() {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setTest({ phase: "sending" });
    try {
      const results = await sendTestAlert(
        AbortSignal.any([controller.signal, AbortSignal.timeout(20_000)]),
      );
      if (!controller.signal.aborted) setTest({ phase: "result", results });
    } catch {
      if (!controller.signal.aborted) setTest({ phase: "unavailable" });
    } finally {
      active.current = null;
      if (!controller.signal.aborted) onTestFinished();
    }
  }

  return (
    <section aria-labelledby="alert-channels" className="space-y-3">
      <div className="flex flex-wrap items-baseline justify-between gap-3">
        <h2 id="alert-channels" className="section-title text-lg font-semibold">
          Alert channels
        </h2>
        <Button
          type="button"
          onClick={() => void testChannels()}
          disabled={test.phase === "sending"}
        >
          Send test alert
        </Button>
      </div>
      {remote.snapshot && (
        <ul className="panel divide-y divide-border">
          {remote.snapshot.value.channels.map((item) => (
            <li key={item.channel} className="space-y-1 px-4 py-3">
              <h3 className="font-medium">{channelName[item.channel]}</h3>
              <p className="text-sm text-muted-foreground">
                Last grouped send:{" "}
                {item.last_grouped_at ? <DateTime value={item.last_grouped_at} /> : "None"}
              </p>
              <p className="text-sm wrap-anywhere text-muted-foreground">
                Last error:{" "}
                {item.last_error_at ? (
                  <>
                    {item.last_error}
                    {" · "}
                    <DateTime value={item.last_error_at} />
                  </>
                ) : (
                  "None"
                )}
              </p>
            </li>
          ))}
        </ul>
      )}
      <div role="status" className="text-sm">
        {test.phase === "sending" && "Sending test alerts…"}
        {test.phase === "unavailable" &&
          "Could not get test results. A queued test may still be sent."}
        {test.phase === "result" && (
          <ul aria-label="Test alert results" className="panel divide-y divide-border">
            {test.results.map((item) => (
              <li key={item.channel} className="px-4 py-3">
                {channelName[item.channel]}:{" "}
                {item.sent_at
                  ? "Sent"
                  : item.last_error
                    ? `Failed; queued for retry (${item.last_error})`
                    : "Queued"}
              </li>
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}
