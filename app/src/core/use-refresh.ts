import { useEffect, useReducer, type Dispatch } from "react";
import { initialRemote, refreshFailure, refreshRemote, type Refresh } from "./remote";
import { singleFlight } from "./single-flight";

const REFRESH_INTERVAL_MS = 30_000;

export function useRefresh<T>(
  load: (signal: AbortSignal) => Promise<T>,
  dispatch: Dispatch<Refresh<T>>,
  refreshKey: number,
) {
  useEffect(() => {
    const flight = singleFlight(
      (signal) => {
        dispatch({ type: "started" });
        return load(signal);
      },
      (value) => dispatch({ type: "received", value, at: Date.now() }),
      (error) => dispatch(refreshFailure(error)),
    );

    function offline() {
      flight.cancel();
      dispatch({ type: "lost" });
    }

    function refresh() {
      if (navigator.onLine) void flight.run();
      else offline();
    }

    function foreground() {
      if (document.visibilityState === "visible") refresh();
    }

    function restored(event: PageTransitionEvent) {
      if (event.persisted) foreground();
    }

    refresh();
    const timer = window.setInterval(foreground, REFRESH_INTERVAL_MS);
    document.addEventListener("visibilitychange", foreground);
    window.addEventListener("focus", foreground);
    window.addEventListener("pageshow", restored);
    window.addEventListener("offline", offline);
    window.addEventListener("online", foreground);
    return () => {
      flight.cancel();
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
