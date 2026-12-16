import { describe, expect, it } from "vitest";
import type { CheckGroup } from "./api";
import { discardChangedPreferences, isGroupOpen, type GroupPreferences } from "./group-preferences";

const backups: CheckGroup = { name: "backups", status: "ok", checks: [] };

describe("check group expansion", () => {
  it.each([
    ["ok", false],
    ["warn", true],
    ["fail", true],
    ["stale", true],
  ] as const)("defaults %s groups to open=%s", (status, open) => {
    expect(isGroupOpen({ ...backups, status }, {})).toBe(open);
  });

  it("honors both directions of preference without affecting other groups", () => {
    const vps = { ...backups, name: "vps", status: "fail" } as const;
    const preferences = discardChangedPreferences([backups, vps], {
      backups: { status: "ok", open: true },
      vps: { status: "fail", open: false },
    });
    expect(isGroupOpen(backups, preferences)).toBe(true);
    expect(isGroupOpen(vps, preferences)).toBe(false);
    expect(isGroupOpen({ ...vps, name: "Pocket" }, preferences)).toBe(true);
  });

  it("forgets an override on a status transition, even after the status returns", () => {
    const preferences: GroupPreferences = { backups: { status: "ok", open: true } };
    const failing = { ...backups, status: "fail" } as const;
    expect(isGroupOpen(failing, preferences)).toBe(true);
    const reset = discardChangedPreferences([failing], preferences);
    expect(isGroupOpen(backups, reset)).toBe(false);
  });
});
