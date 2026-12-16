import { expect, it } from "vitest";
import type { MessagesPage } from "../../core/agents-api";
import { mergeLatest, prependOlder } from "./messages";

function page(session_id: string, ids: string[], next_before?: string): MessagesPage {
  return {
    session_id,
    workspace: "Fixture workspace",
    name: "Planner",
    status: "idle",
    draft_check: true,
    next_before,
    messages: ids.map((id) => ({ id, role: "assistant", timestamp: "", text: id })),
  };
}

it("keeps loaded ancestors without retaining abandoned messages or duplicated pages", () => {
  const latest = page("session", ["b", "abandoned"], "b");
  const loaded = prependOlder(latest, page("session", ["a"]), "b");
  const merged = mergeLatest(loaded, page("session", ["b", "active"], "b"));
  expect(merged).toEqual(page("session", ["a", "b", "active"]));
});

it("ignores an older response after switching sessions or cursors", () => {
  const older = page("before", ["old-prefix"]);
  const fresh = page("after", ["new-first"], "new-first");
  expect(mergeLatest(page("before", ["prefix", "old-first"]), fresh)).toEqual(fresh);
  expect(prependOlder(fresh, older, "new-first")).toEqual(fresh);
  expect(prependOlder(fresh, { ...older, session_id: "after" }, "old-first")).toEqual(fresh);
});

it("uses status from the latest poll, not an older page", () => {
  const recent = page("session", ["b"], "b");
  const loaded = prependOlder(recent, { ...page("session", ["a"]), status: "done" }, "b");
  expect(loaded.status).toBe("idle");
  const latest = { ...recent, status: "working" } satisfies MessagesPage;
  expect(mergeLatest(loaded, latest)).toEqual({
    ...page("session", ["a", "b"]),
    status: "working",
  });
});
