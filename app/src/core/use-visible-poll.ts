import { useEffect } from "react";
import { singleFlight } from "./single-flight";

export function useVisiblePoll<T>(
  load: (signal: AbortSignal) => Promise<T>,
  receive: (value: T) => void,
  fail: (error: unknown) => void,
  interval: number,
) {
  useEffect(() => {
    let timer: number | undefined;
    const flight = singleFlight(load, receive, fail);

    function poll() {
      if (document.visibilityState === "visible") void flight.run();
    }

    function stop() {
      window.clearInterval(timer);
      timer = undefined;
      flight.cancel();
    }

    function visibilityChanged() {
      if (document.visibilityState !== "visible") stop();
      else if (timer === undefined) {
        poll();
        timer = window.setInterval(poll, interval);
      }
    }

    visibilityChanged();
    document.addEventListener("visibilitychange", visibilityChanged);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", visibilityChanged);
    };
  }, [load, receive, fail, interval]);
}
