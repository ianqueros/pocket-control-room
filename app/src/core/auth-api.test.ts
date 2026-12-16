import { afterEach, expect, it, vi } from "vitest";
import { restoreSession, signInWithPassword } from "./auth-api";

function installStorageAndLocks() {
  const entries = new Map<string, string>();
  vi.stubGlobal("navigator", { locks: { request: (_key: string, work: () => unknown) => work() } });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => entries.get(key) ?? null,
    setItem: (key: string, value: string) => entries.set(key, value),
    removeItem: (key: string) => entries.delete(key),
  });
}

const refreshHint = { headers: { "X-Pocket-Refresh": "available" } };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("does not send an automatic refresh on the first visit without a refresh cookie", async () => {
  installStorageAndLocks();
  const signedOut = { authenticated: false, zone: "public" };
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(signedOut));
  vi.stubGlobal("fetch", fetch);

  await expect(restoreSession()).resolves.toEqual(signedOut);
  expect(fetch.mock.calls.map(([path]) => path)).toEqual(["/api/auth/session"]);
});

it("shares one refresh when multiple requests discover the expired access cookie", async () => {
  installStorageAndLocks();
  const live = { authenticated: true, zone: "public" };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ ...live, authenticated: false }, refreshHint))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json(live));
  vi.stubGlobal("fetch", fetch);

  await expect(Promise.all([restoreSession(), restoreSession()])).resolves.toEqual([live, live]);
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([
    "/api/auth/session",
    "/api/auth/refresh",
    "/api/auth/session",
  ]);
});

it("does not send a possibly consumed refresh cookie again after a lost response", async () => {
  installStorageAndLocks();
  const signedOut = { authenticated: false, zone: "public" };
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json(signedOut, refreshHint))
    .mockRejectedValueOnce(new TypeError("Network error"))
    .mockResolvedValueOnce(Response.json(signedOut, refreshHint));
  vi.stubGlobal("fetch", fetch);

  await expect(restoreSession()).rejects.toThrow("Network error");
  await expect(restoreSession()).resolves.toEqual(signedOut);
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([
    "/api/auth/session",
    "/api/auth/refresh",
    "/api/auth/session",
  ]);
});

it("honors refresh Retry-After without blocking explicit sign-in", async () => {
  installStorageAndLocks();
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
  const signedOut = { authenticated: false, zone: "private" };
  const live = { ...signedOut, authenticated: true };
  const limit = () => new Response(null, { status: 429, headers: { "Retry-After": "20" } });
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json(signedOut, refreshHint))
    .mockResolvedValueOnce(limit())
    .mockResolvedValueOnce(Response.json(signedOut, refreshHint))
    .mockResolvedValueOnce(Response.json(signedOut, refreshHint))
    .mockResolvedValueOnce(limit())
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockResolvedValueOnce(Response.json(live));
  vi.stubGlobal("fetch", fetch);

  await expect(restoreSession()).resolves.toEqual(signedOut);
  now.mockReturnValue(20_999);
  await expect(restoreSession()).resolves.toEqual(signedOut);
  now.mockReturnValue(21_000);
  await expect(restoreSession()).resolves.toEqual(signedOut);
  await expect(signInWithPassword("fixture")).resolves.toEqual(live);
  expect(fetch.mock.calls.map(([path]) => path)).toEqual([
    "/api/auth/session",
    "/api/auth/refresh",
    "/api/auth/session",
    "/api/auth/session",
    "/api/auth/refresh",
    "/api/auth/password",
    "/api/auth/session",
  ]);
});
