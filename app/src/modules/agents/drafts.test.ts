import { describe, expect, it } from "vitest";
import { createDraftStore } from "./drafts";

const pane = "wA:p1";
const other = "wA:p2";

describe("agent drafts", () => {
  it("keeps separate drafts across pane switches and clears only the delivered pane", () => {
    const store = createDraftStore();
    store.dispatch(pane, { type: "text", text: "First draft" });
    store.dispatch(other, { type: "text", text: "Second draft" });
    expect(store.get(pane).text).toBe("First draft");
    store.dispatch(pane, { type: "send-started" });
    store.dispatch(pane, { type: "send-finished", outcome: "sent" });
    expect(store.get(pane)).toMatchObject({
      text: "",
      images: [],
      sending: false,
      outcome: "sent",
    });
    expect(store.get(other).text).toBe("Second draft");
  });

  it("requests a reload only for a changed session and retains the draft on all failures", () => {
    const store = createDraftStore();
    const file = new File(["synthetic"], "attachment.png", { type: "image/png" });
    store.dispatch(pane, { type: "text", text: "/plan this" });
    store.dispatch(pane, { type: "add", image: { key: 1, file, phase: "uploading" } });
    store.dispatch(pane, { type: "upload-finished", key: 1, uploadId: "uploaded" });
    for (const outcome of ["session_changed", "agent_blocked", "failed"] as const) {
      const previous = store.get(pane);
      store.dispatch(pane, { type: "send-started" });
      store.dispatch(pane, { type: "send-finished", outcome });
      expect(store.get(pane)).toEqual({
        text: "/plan this",
        images: [{ key: 1, file, phase: "ready", uploadId: "uploaded" }],
        sending: false,
        outcome,
        conflict: null,
        revision: previous.revision + (outcome === "session_changed" ? 1 : 0),
      });
    }
  });

  it("keeps the Pocket draft while the omp draft decision is pending, cancelled, or resolved", () => {
    const store = createDraftStore();
    const conflict = {
      session: "current",
      details: {
        code: "draft_present",
        draft: "omp draft",
        draft_sha256: "a".repeat(64),
      },
    } as const;
    store.dispatch(pane, { type: "text", text: "/help" });
    store.dispatch(pane, { type: "send-started" });
    store.dispatch(pane, { type: "draft-conflict", conflict });
    expect(store.get(pane)).toMatchObject({
      text: "/help",
      sending: false,
      outcome: null,
      conflict,
    });

    store.dispatch(pane, { type: "draft-cancel" });
    expect(store.get(pane)).toMatchObject({ text: "/help", conflict: null, outcome: "cancelled" });

    // A later choice clears the prompt while it sends, and only success empties the draft.
    store.dispatch(pane, { type: "draft-conflict", conflict });
    store.dispatch(pane, { type: "send-started" });
    expect(store.get(pane)).toMatchObject({ text: "/help", sending: true, conflict: null });
    store.dispatch(pane, { type: "send-finished", outcome: "sent" });
    expect(store.get(pane)).toMatchObject({ text: "", conflict: null, outcome: "sent" });
  });

  it("does not restore a removed image when its upload finishes", () => {
    const store = createDraftStore();
    const file = new File(["synthetic"], "removed.png", { type: "image/png" });
    store.dispatch(pane, { type: "add", image: { key: 1, file, phase: "uploading" } });
    store.dispatch(pane, { type: "remove", key: 1 });
    store.dispatch(pane, { type: "upload-finished", key: 1, uploadId: "uploaded" });
    expect(store.get(pane).images).toEqual([]);
  });
});
