import { useEffect, useReducer, type Dispatch } from "react";
import { initialRemote, refreshFailure, refreshRemote, type Refresh } from "./remote";

const REFRESH_INTERVAL_MS = 30_000;
const REQUEST_TIMEOUT_MS = 8_000;

export function useRefresh<T>(
  load: (signal: AbortSignal) => Promise<T>,
  dispatch: Dispatch<Refresh<T>>,
  refreshKey: number,
) {
  useEffect(() => {
    let active: AbortController | null = null;

    function cancel() {
      active?.abort();
      active = null;
    }

    function offline() {
      cancel();
      dispatch({ type: "lost" });
    }

    async function refresh() {
      if (active) return;
      if (!navigator.onLine) {
        offline();
        return;
      }
      const request = new AbortController();
      active = request;
      const timeout = window.setTimeout(() => request.abort(), REQUEST_TIMEOUT_MS);
      dispatch({ type: "started" });
      try {
        const value = await load(request.signal);
        if (active === request) dispatch({ type: "received", value, at: Date.now() });
      } catch (error) {
        if (active === request) dispatch(refreshFailure(error));
      } finally {
        window.clearTimeout(timeout);
        if (active === request) active = null;
      }
    }

    function foreground() {
      if (document.visibilityState === "visible") void refresh();
    }

    function restored(event: PageTransitionEvent) {
      if (event.persisted) foreground();
    }

    void refresh();
    const timer = window.setInterval(foreground, REFRESH_INTERVAL_MS);
    document.addEventListener("visibilitychange", foreground);
    window.addEventListener("focus", foreground);
    window.addEventListener("pageshow", restored);
    window.addEventListener("offline", offline);
    window.addEventListener("online", foreground);
    return () => {
      cancel();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", foreground);
      window.removeEventListener("focus", foreground);
      window.removeEventListener("pageshow", restored);
      window.removeEventListener("offline", offline);
      window.removeEventListener("online", foreground);
    };
  }, [dispatch, load, refreshKey]);
}

export function useRemote<T>(load: (signal: AbortSignal) => Promise<T>, refreshKey: number) {
  const [state, dispatch] = useReducer(refreshRemote<T>, null, initialRemote<T>);
  useRefresh(load, dispatch, refreshKey);
  return state;
}
