import { expect, it } from "vitest";
import { formatAge } from "./relative-time";

it.each([
  [-1_000, "just now"],
  [999, "just now"],
  [1_000, "1 s ago"],
  [59_999, "59 s ago"],
  [60_000, "1 min ago"],
  [3_599_999, "59 min ago"],
  [3_600_000, "1 h ago"],
  [86_399_999, "23 h ago"],
  [86_400_000, "1 day ago"],
  [259_200_000, "3 days ago"],
])("formats an age of %d ms as %s", (difference, expected) => {
  const timestamp = Date.UTC(2026, 4, 18);
  expect(formatAge(timestamp, timestamp + difference)).toBe(expected);
});
