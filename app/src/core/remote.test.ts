import { describe, expect, it } from "vitest";
import { ApiError } from "./api";
import { initialRemote, refreshFailure, refreshRemote } from "./remote";

describe("refreshing a last-good snapshot", () => {
  it("does not label retained results fresh until a new successful response", () => {
    const original = refreshRemote(initialRemote<string[]>(), {
      type: "received",
      value: ["review"],
      at: 100,
    });
    const checking = refreshRemote(original, { type: "started" });
    expect(checking.phase).toBe("checking");
    const unavailable = refreshRemote(checking, refreshFailure(new ApiError(503)));
    expect(unavailable).toEqual({ phase: "unavailable", snapshot: { value: ["review"], at: 100 } });
    const retrying = refreshRemote(unavailable, { type: "started" });
    expect(retrying).toEqual(unavailable);
    const recovered = refreshRemote(retrying, { type: "received", value: [], at: 200 });
    expect(recovered).toEqual({ phase: "available", snapshot: { value: [], at: 200 } });
  });

  it.each([401, 403, 404, 409])("drops a previously visible document after HTTP %s", (status) => {
    const original = refreshRemote(initialRemote<string>(), {
      type: "received",
      value: "old document",
      at: 100,
    });
    const rejected = refreshRemote(original, refreshFailure(new ApiError(status)));
    expect(rejected).toEqual({ phase: "rejected", status, snapshot: null });
    const unreachable = refreshRemote(rejected, refreshFailure(new TypeError("Failed to fetch")));
    expect(unreachable.snapshot).toBeNull();
  });
});
