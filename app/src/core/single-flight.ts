const REQUEST_TIMEOUT_MS = 8_000;

/** Keep one request in flight and ignore any completion after its scope is cancelled. */
export function singleFlight<T>(
  load: (signal: AbortSignal) => Promise<T>,
  receive: (value: T) => void,
  fail: (error: unknown) => void,
) {
  let active: AbortController | undefined;
  let deadline: number | undefined;

  function clear() {
    window.clearTimeout(deadline);
    deadline = undefined;
    active = undefined;
  }

  return {
    async run() {
      if (active) return;
      const request = new AbortController();
      active = request;
      deadline = window.setTimeout(() => request.abort(), REQUEST_TIMEOUT_MS);
      try {
        const value = await load(request.signal);
        if (active === request) receive(value);
      } catch (error) {
        if (active === request) fail(error);
      } finally {
        if (active === request) clear();
      }
    },
    cancel() {
      const request = active;
      clear();
      request?.abort();
    },
  };
}
