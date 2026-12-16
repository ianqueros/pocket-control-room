import { useEffect } from "react";

export function useVisiblePoll<T>(
  load: (signal: AbortSignal) => Promise<T>,
  receive: (value: T) => void,
  fail: (error: unknown) => void,
  interval: number,
) {
  useEffect(() => {
    let timer: number | undefined;
    let active: AbortController | undefined;

    async function poll() {
      if (active || document.visibilityState !== "visible") return;
      const request = new AbortController();
      active = request;
      const deadline = window.setTimeout(() => request.abort(), 8_000);
      try {
        const value = await load(request.signal);
        if (active === request) receive(value);
      } catch (error) {
        if (active === request) fail(error);
      } finally {
        window.clearTimeout(deadline);
        if (active === request) active = undefined;
      }
    }

    function stop() {
      window.clearInterval(timer);
      timer = undefined;
      const request = active;
      active = undefined;
      request?.abort();
    }

    function visibilityChanged() {
      if (document.visibilityState !== "visible") stop();
      else if (timer === undefined) {
        void poll();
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
