import { startAuthentication, startRegistration } from "@simplewebauthn/browser";
import { z } from "zod";

const sessionSchema = z.object({ authenticated: z.boolean(), zone: z.enum(["public", "private"]) });
export type Session = z.infer<typeof sessionSchema>;

const base64url = z.string().regex(/^[\w-]+$/);
const loginOptions = z.looseObject({
  challenge: base64url,
  rpId: z.string().min(1),
  userVerification: z.literal("required"),
});
const registerOptions = z.looseObject({
  challenge: base64url,
  rp: z.object({ id: z.string().min(1), name: z.string().min(1) }),
  user: z.object({ id: base64url, name: z.string().min(1), displayName: z.string().min(1) }),
  pubKeyCredParams: z
    .array(z.object({ type: z.literal("public-key"), alg: z.number().int() }))
    .min(1),
  authenticatorSelection: z.looseObject({ userVerification: z.literal("required") }),
});

class AuthError extends Error {
  constructor(
    readonly status: number,
    readonly retryAfter: string | null,
  ) {
    super(`Pocket authentication returned HTTP ${status}`);
  }
}

async function authRequest(path: string, body?: object) {
  const response = await fetch(`/api/auth/${path}`, {
    method: body ? "POST" : "GET",
    headers: body
      ? { Accept: "application/json", "Content-Type": "application/json" }
      : { Accept: "application/json" },
    body: body ? JSON.stringify(body) : undefined,
    cache: "no-store",
    redirect: "error",
  });
  if (!response.ok) throw new AuthError(response.status, response.headers.get("Retry-After"));
  return response;
}

async function getSession() {
  const response = await authRequest("session");
  return {
    session: sessionSchema.parse(await response.json()),
    canRefresh: response.headers.get("X-Pocket-Refresh") === "available",
  };
}

async function changeSession<T>(callback: () => Promise<T>): Promise<T> {
  return navigator.locks ? await navigator.locks.request("pocket-session", callback) : callback();
}

let restoring: Promise<Session> | undefined;
const refreshMarker = "pocket.refresh-state";

function beginRefresh() {
  try {
    const state = localStorage.getItem(refreshMarker);
    if (state === "pending" || Number(state) > Date.now()) return false;
    localStorage.setItem(refreshMarker, "pending");
    return true;
  } catch {
    return false;
  }
}

function finishSessionChange(retryAfter?: string | null) {
  try {
    if (retryAfter === undefined) localStorage.removeItem(refreshMarker);
    else {
      const now = Date.now();
      const retryAt = retryAfter
        ? /^\d+$/.test(retryAfter)
          ? now + Number(retryAfter) * 1000
          : Date.parse(retryAfter)
        : NaN;
      localStorage.setItem(
        refreshMarker,
        String(Number.isFinite(retryAt) ? retryAt : now + 60_000),
      );
    }
  } catch {
    // If the browser blocks storage, automatic refresh is disabled.
  }
}

export function restoreSession(): Promise<Session> {
  // Recheck under a cross-tab lock before using the one-use refresh cookie. Never retry
  // an ambiguous refresh or auto-rotate in browsers that can't coordinate across tabs.
  restoring ??= changeSession(async () => {
    const { session, canRefresh } = await getSession();
    if (session.authenticated || !canRefresh || !navigator.locks || !beginRefresh()) return session;
    try {
      await authRequest("refresh", {});
    } catch (error) {
      if (error instanceof AuthError && [401, 403, 429].includes(error.status)) {
        finishSessionChange(error.status === 429 ? error.retryAfter : undefined);
        return session;
      }
      throw error; // Keep the marker after an ambiguous failure, including across tabs.
    }
    finishSessionChange();
    return (await getSession()).session;
  }).finally(() => {
    restoring = undefined;
  });
  return restoring;
}

const sessionListeners = new Set<(session: Session) => void>();

export function subscribeToSession(listener: (session: Session) => void) {
  sessionListeners.add(listener);
  return () => {
    sessionListeners.delete(listener);
  };
}

export async function recoverSession() {
  const session = await restoreSession();
  for (const listener of sessionListeners) listener(session);
  return session.authenticated;
}

async function authenticate(path: string, payload: object) {
  return changeSession(async () => {
    await authRequest(path, payload);
    finishSessionChange();
    return (await getSession()).session;
  });
}

export async function signInWithPasskey() {
  const optionsJSON = loginOptions.parse(await (await authRequest("login/options", {})).json());
  const credential = await startAuthentication({ optionsJSON });
  return authenticate("login/verify", credential);
}

export function signInWithPassword(password: string) {
  return authenticate("password", { password });
}

export async function registerPasskey() {
  const optionsJSON = registerOptions.parse(
    await (await authRequest("register/options", {})).json(),
  );
  const credential = await startRegistration({ optionsJSON });
  await authRequest("register/verify", credential);
}

export function signOut() {
  return authenticate("logout", {});
}

export function authErrorMessage(error: unknown, fallback: string) {
  return error instanceof AuthError && error.status === 429
    ? "Too many attempts. Wait a moment and try again."
    : fallback;
}
