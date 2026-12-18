import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getApi, postApi } from "../../core/api";
import {
  getAgentMessages,
  getAgents,
  getPasswordPrompts,
  sendAgentPassword,
  sendAgentPrompt,
  uploadAgentImage,
} from "./agents-api";
import { agentsKey } from "./agents-key";

const signal = new AbortController().signal;
const pane = {
  pane_id: "w1:p2",
  workspace_id: "w1",
  workspace: "",
  tab_id: "w1:t1",
  tab: "",
  name: "",
};
const agent = {
  ...pane,
  title: "",
  status: "unknown",
  cwd: "",
  session_id: "",
  preview: "",
  password_prompt: false,
  draft_check: true,
};
const uploadId = "a0".repeat(16);
const passwordPrompt = { ...pane, prompt: "[sudo] password:", fingerprint: "f0".repeat(32) };
const promptInput = { text: "Continue", upload_ids: [uploadId], session_id: "session-1" };
const passwordInput = { secret: "fixture", fingerprint: passwordPrompt.fingerprint };
const message = { id: "message-1", role: "assistant", timestamp: "", text: "# Reply\n" };
const page = {
  session_id: "session-1",
  workspace: "Fixture workspace",
  name: "Planner",
  status: "working",
  draft_check: true,
  messages: [message],
};
const image = new File(["fixture"], "image.png", { type: "image/png" });
const storageKey = "pocket-agents-key";
const key = "testing-agents-key";

function reply(response: Response) {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response);
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

beforeEach(() => {
  const entries = new Map([[storageKey, key]]);
  vi.stubGlobal("localStorage", {
    getItem: (name: string) => entries.get(name) ?? null,
    setItem: (name: string, value: string) => entries.set(name, value),
    removeItem: (name: string) => entries.delete(name),
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("Agents key", () => {
  it.each([
    { url: "/api/agents", send: () => getAgents(signal) },
    { url: "/api/agents/password-prompts", send: () => getPasswordPrompts(signal) },
    {
      url: "/api/agents/w1%3Ap2/messages",
      send: () => getAgentMessages(pane.pane_id, signal),
    },
    {
      url: "/api/agents/w1%3Ap2/messages?before=older",
      send: () => getAgentMessages(pane.pane_id, signal, "older"),
    },
    { url: "/api/agents/uploads", send: () => uploadAgentImage(image, signal) },
    {
      url: "/api/agents/w1%3Ap2/prompt",
      send: () => sendAgentPrompt(pane.pane_id, promptInput, signal),
    },
    {
      url: "/api/agents/panes/w1%3Ap2/password",
      send: () => sendAgentPassword(pane.pane_id, passwordInput, signal),
    },
  ])("authenticates $url and clears a rejected key", async ({ url, send }) => {
    const fetch = reply(new Response(key, { status: 401 }));
    localStorage.setItem("unrelated", "preserved");
    await expect(send()).rejects.toThrow(/^Pocket API returned HTTP 401$/);
    expect(fetch).toHaveBeenCalledWith(
      url,
      expect.objectContaining({
        cache: "no-store",
        redirect: "error",
        headers: expect.objectContaining({ Authorization: `Bearer ${key}` }),
        signal,
      }),
    );
    expect(localStorage.getItem(storageKey)).toBeNull();
    expect(localStorage.getItem("unrelated")).toBe("preserved");
  });

  it("does not authenticate non-Agents GET or POST requests", async () => {
    const fetch = reply(new Response(null, { status: 200 }));
    fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
    await expect(getApi("/api/health", signal)).rejects.toThrow(/^Pocket API returned HTTP 401$/);
    await postApi("/api/alerts/test", { "X-Pocket-Intent": "test-alert" }, signal, 200);
    expect(fetch).toHaveBeenCalledTimes(2);
    for (const [, init] of fetch.mock.calls) {
      expect(new Headers(init?.headers).has("Authorization")).toBe(false);
    }
    expect(localStorage.getItem(storageKey)).toBe(key);
  });

  it("keeps the Agents key and never replays a write when the Pocket session expires", async () => {
    const fetch = reply(
      Response.json({ authenticated: false, zone: "public" }),
    ).mockResolvedValueOnce(
      new Response(null, { status: 401, headers: { "X-Pocket-Session": "required" } }),
    );
    vi.stubGlobal("navigator", {});
    await expect(sendAgentPrompt(pane.pane_id, promptInput, signal)).rejects.toThrow(
      "Agents API request failed",
    );
    expect(fetch.mock.calls.map(([path]) => path)).toEqual([
      "/api/agents/w1%3Ap2/prompt",
      "/api/auth/session",
    ]);
    expect(localStorage.getItem(storageKey)).toBe(key);
  });

  it("does not replay an Agents write even when Pocket recovers the session", async () => {
    const fetch = reply(
      Response.json({ authenticated: true, zone: "public" }),
    ).mockResolvedValueOnce(
      new Response(null, { status: 401, headers: { "X-Pocket-Session": "required" } }),
    );
    vi.stubGlobal("navigator", {});
    await expect(sendAgentPrompt(pane.pane_id, promptInput, signal)).rejects.toThrow(
      "Agents API request failed",
    );
    expect(fetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect(localStorage.getItem(storageKey)).toBe(key);
  });

  it("retries an Agents read after recovering the Pocket session", async () => {
    const fetch = reply(Response.json({ agents: [agent] }))
      .mockResolvedValueOnce(
        new Response(null, { status: 401, headers: { "X-Pocket-Session": "required" } }),
      )
      .mockResolvedValueOnce(Response.json({ authenticated: true, zone: "public" }));
    vi.stubGlobal("navigator", {});
    await expect(getAgents(signal)).resolves.toEqual([agent]);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(localStorage.getItem(storageKey)).toBe(key);
  });

  it("keeps a replacement key when an earlier request returns 401", async () => {
    const { promise, resolve } = Promise.withResolvers<Response>();
    const fetch = reply(Response.json({ agents: [] })).mockReturnValueOnce(promise);
    const pendingRequest = getAgents(signal);
    localStorage.setItem(storageKey, "replacement-key");
    resolve(new Response(null, { status: 401 }));
    await expect(pendingRequest).rejects.toThrow(/^Pocket API returned HTTP 401$/);
    expect(localStorage.getItem(storageKey)).toBe("replacement-key");
    await expect(getAgents(signal)).resolves.toEqual([]);
    expect(fetch).toHaveBeenLastCalledWith(
      "/api/agents",
      expect.objectContaining({
        headers: expect.objectContaining({ Authorization: "Bearer replacement-key" }),
      }),
    );
  });

  it("does not send an Agents request without a key", async () => {
    localStorage.removeItem(storageKey);
    const fetch = reply(Response.json({ agents: [] }));
    await expect(getAgents(signal)).rejects.toThrow(/^Pocket API returned HTTP 401$/);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("stops using a rejected key even when local storage refuses removal", async () => {
    const fetch = reply(new Response(null, { status: 401 }));
    const remove = vi.spyOn(localStorage, "removeItem").mockImplementation(() => {
      throw new Error("Storage unavailable");
    });
    try {
      await expect(getAgents(signal)).rejects.toThrow(/^Pocket API returned HTTP 401$/);
      expect(agentsKey.snapshot()).toBeNull();
      await expect(getAgents(signal)).rejects.toThrow(/^Pocket API returned HTTP 401$/);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      remove.mockRestore();
      agentsKey.forget();
    }
  });

  it("does not expose credentials in fetch errors", async () => {
    reply(new Response()).mockRejectedValueOnce(new TypeError(`Bad header Bearer ${key}`));
    await expect(getAgents(signal)).rejects.toThrow(/^Agents API request failed$/);
  });

  it.each(["", ".", "..", "w1/p2"])("does not send credentials for invalid pane %j", async (id) => {
    const fetch = reply(new Response());
    await expect(getAgentMessages(id, signal)).rejects.toThrow(/^Invalid Agents pane$/);
    await expect(sendAgentPrompt(id, promptInput, signal)).rejects.toThrow(/^Invalid Agents pane$/);
    await expect(sendAgentPassword(id, passwordInput, signal)).rejects.toThrow(
      /^Invalid Agents pane$/,
    );
    expect(fetch).not.toHaveBeenCalled();
    expect(localStorage.getItem(storageKey)).toBe(key);
  });
});

describe("agent API response validation", () => {
  it("allows blank listing labels and a pane without a session", async () => {
    reply(Response.json({ agents: [agent] }));
    await expect(getAgents(signal)).resolves.toEqual([agent]);
  });

  it.each([
    { workspace_id: "" },
    { tab_id: "" },
    { status: "paused" },
    { password_prompt: 1 },
    { draft_check: "yes" },
  ])("rejects a malformed agent: %j", async (changes) => {
    reply(Response.json({ agents: [{ ...agent, ...changes }] }));
    await expect(getAgents(signal)).rejects.toThrow("Invalid agents API response");
  });

  it("accepts a lowercase hex password prompt fingerprint", async () => {
    reply(Response.json({ prompts: [passwordPrompt] }));
    await expect(getPasswordPrompts(signal)).resolves.toEqual([passwordPrompt]);
  });

  it.each(["F0".repeat(32), "f0".repeat(31)])(
    "rejects a malformed fingerprint %j",
    async (value) => {
      reply(Response.json({ prompts: [{ ...passwordPrompt, fingerprint: value }] }));
      await expect(getPasswordPrompts(signal)).rejects.toThrow("Invalid agents API response");
    },
  );

  it("allows a final message page without a cursor or a message timestamp", async () => {
    reply(Response.json(page));
    await expect(getAgentMessages(pane.pane_id, signal)).resolves.toEqual(page);
  });

  it("uses opaque cursors without splitting query parameters", async () => {
    const previous = { ...page, next_before: "older+entry&x=1" };
    const fetch = reply(Response.json(previous));
    await expect(getAgentMessages(pane.pane_id, signal, "entry+1&limit=1")).resolves.toEqual(
      previous,
    );
    expect(fetch).toHaveBeenCalledWith(
      "/api/agents/w1%3Ap2/messages?before=entry%2B1%26limit%3D1",
      expect.objectContaining({ signal }),
    );
  });

  it.each([
    { ...page, session_id: "" },
    { ...page, status: "busy" },
    { ...page, workspace: null },
    { ...page, name: undefined },
    { ...page, messages: [{ ...message, id: "" }] },
    { ...page, messages: [{ ...message, role: "tool" }] },
    { ...page, next_before: null },
  ])("rejects a malformed message page: %j", async (value) => {
    reply(Response.json(value));
    await expect(getAgentMessages(pane.pane_id, signal)).rejects.toThrow(
      "Invalid agents API response",
    );
  });

  it("posts the original image file and validates the returned ID", async () => {
    const fetch = reply(Response.json({ upload_id: uploadId }, { status: 201 }));
    await expect(uploadAgentImage(image, signal)).resolves.toBe(uploadId);
    expect(fetch).toHaveBeenCalledWith(
      "/api/agents/uploads",
      expect.objectContaining({ body: image }),
    );
  });

  it.each(["A0".repeat(16), "a0".repeat(15)])("rejects a malformed upload ID %j", async (value) => {
    reply(Response.json({ upload_id: value }, { status: 201 }));
    await expect(uploadAgentImage(image, signal)).rejects.toThrow("Invalid agents API response");
  });
});

describe("agent mutation outcomes", () => {
  it("reports empty 204 responses as sent", async () => {
    reply(new Response(null, { status: 204 }));
    await expect(sendAgentPrompt(pane.pane_id, promptInput, signal)).resolves.toBe("sent");
    await expect(sendAgentPassword(pane.pane_id, passwordInput, signal)).resolves.toBe("sent");
  });

  it.each(["session_changed", "agent_blocked"])("reports the prompt conflict %s", async (code) => {
    reply(Response.json({ error: "No prompt sent", code }, { status: 409 }));
    await expect(sendAgentPrompt(pane.pane_id, promptInput, signal)).resolves.toBe(code);
  });

  it.each(["draft_present", "draft_changed"])("returns the omp draft for %s", async (code) => {
    const draft = "Unsent <b>draft</b>\nsecond line";
    const draft_sha256 = "ab".repeat(32);
    reply(Response.json({ error: "Draft", code, draft, draft_sha256 }, { status: 409 }));
    await expect(sendAgentPrompt(pane.pane_id, promptInput, signal)).resolves.toEqual({
      code,
      draft,
      draft_sha256,
    });
  });

  it.each([
    { error: "Draft", code: "draft_present" },
    { error: "Draft", code: "draft_present", draft: "x", draft_sha256: "short" },
    { error: "Draft", code: "draft_changed", draft: 1, draft_sha256: "ab".repeat(32) },
  ])("rejects a malformed draft conflict: %j", async (body) => {
    reply(Response.json(body, { status: 409 }));
    await expect(sendAgentPrompt(pane.pane_id, promptInput, signal)).rejects.toThrow(
      /^Invalid agents API response$/,
    );
  });

  it("sends the chosen draft action with the prompt", async () => {
    const fetch = reply(new Response(null, { status: 204 }));
    const input = {
      ...promptInput,
      draft_action: "overwrite",
      draft_sha256: "ab".repeat(32),
    } as const;
    await expect(sendAgentPrompt(pane.pane_id, input, signal)).resolves.toBe("sent");
    expect(JSON.parse(fetch.mock.calls[0]![1]!.body as string)).toEqual(input);
  });

  it("reports a changed password prompt", async () => {
    reply(
      Response.json({ error: "Prompt changed", code: "password_prompt_changed" }, { status: 409 }),
    );
    await expect(sendAgentPassword(pane.pane_id, passwordInput, signal)).resolves.toBe(
      "password_prompt_changed",
    );
  });

  it.each([
    '{"code":"password_prompt_changed"}',
    '{"error":"unexpected","code":"agent_blocked"}',
    "malformed response containing private data",
  ])("rejects malformed password conflicts without exposing response content", async (body) => {
    reply(new Response(body, { status: 409 }));
    await expect(sendAgentPassword(pane.pane_id, passwordInput, signal)).rejects.toThrow(
      /^Invalid agents API response$/,
    );
  });

  it("does not treat a password conflict as an agent prompt conflict", async () => {
    reply(
      Response.json({ error: "Prompt changed", code: "password_prompt_changed" }, { status: 409 }),
    );
    await expect(sendAgentPrompt(pane.pane_id, promptInput, signal)).rejects.toThrow(
      /^Invalid agents API response$/,
    );
  });

  it("does not expose the upstream error body on other failures", async () => {
    reply(Response.json({ error: "private detail" }, { status: 403 }));
    await expect(sendAgentPassword(pane.pane_id, passwordInput, signal)).rejects.toThrow(
      /^Pocket API returned HTTP 403$/,
    );
  });
});
