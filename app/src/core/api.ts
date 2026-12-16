import { recoverSession } from "./auth-api";

export class ApiError extends Error {
  constructor(readonly status: number) {
    super(`Pocket API returned HTTP ${status}`);
  }
}

export async function requestApi(
  path: string,
  init: Pick<RequestInit, "method" | "signal" | "body"> & { headers?: Record<string, string> },
  status: number,
  alternateStatus?: number,
) {
  const request = {
    ...init,
    headers: { ...init.headers, Accept: "application/json" },
    cache: "no-store",
    redirect: "error",
  } satisfies RequestInit;
  let response = await fetch(path, request);
  if (response.headers.get("X-Pocket-Session") === "required") {
    await response.body?.cancel();
    // A Pocket session failure is not a rejected Agents key. Never replay a write.
    const recovered = await recoverSession();
    if (!recovered || (init.method && init.method !== "GET" && init.method !== "HEAD"))
      throw new Error("Pocket session required");
    response = await fetch(path, request);
    if (response.headers.get("X-Pocket-Session") === "required") {
      await response.body?.cancel();
      throw new Error("Pocket session required");
    }
  }
  if (response.status !== status && response.status !== alternateStatus) {
    throw new ApiError(response.status);
  }
  return response;
}

export function getApi(path: string, signal: AbortSignal, alternateStatus?: number) {
  return requestApi(path, { signal }, 200, alternateStatus);
}

export function postApi(
  path: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  status: number,
  body?: BodyInit,
  alternateStatus?: number,
) {
  return requestApi(path, { method: "POST", headers, signal, body }, status, alternateStatus);
}
