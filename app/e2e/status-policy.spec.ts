import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const cwd = fileURLToPath(new URL("../../", import.meta.url));

// The scheduled worker has no SSH key in this stack. Submit observations through
// its real server endpoint so the browser sees actual incident transitions.
test("Pending and Flapping stay distinct on the board and check detail", async ({ page }) => {
  const fixture = readFileSync(new URL("./collector-report.py", import.meta.url));
  const at = Date.now();
  function submit(samples: [status: "ok" | "fail", secondsAgo: number][]) {
    const runs = samples.map(([status, secondsAgo]) => [
      status,
      new Date(at - secondsAgo * 1_000).toISOString(),
    ]);
    execFileSync(
      "docker",
      ["compose", "exec", "-T", "server", "python", "-", "policy", JSON.stringify(runs)],
      {
        cwd,
        input: fixture,
        stdio: ["pipe", "pipe", "pipe"],
        timeout: 8_000,
      },
    );
  }
  const capture = (name: string) =>
    page.screenshot({
      path: fileURLToPath(new URL(`./screenshots/${name}.png`, import.meta.url)),
      animations: "disabled",
      scale: "css",
    });
  await page.emulateMedia({ colorScheme: "dark", reducedMotion: "reduce" });
  await page.setViewportSize({ width: 390, height: 1024 });
  const hero = page.getByRole("region", { name: "Overall status" });
  const counts = hero.getByRole("list", { name: "Check counts", exact: true });
  const board = page.getByRole("region", { name: "Checks", exact: true });
  const group = board.getByRole("region", { name: "Policy target" });
  const groupButton = group.getByRole("button");
  const filter = board.getByRole("button", { name: "Problems only" });
  const check = group.getByRole("link", { name: "Policy probe" });
  const row = check.locator("xpath=ancestor::li[1]");
  const incident = page
    .getByRole("region", { name: "Open incidents" })
    .getByRole("link", { name: "Policy probe" });
  const current = page.getByRole("status").filter({ hasText: "Current status" });
  const recent = page
    .getByRole("list", { name: "Recent runs, newest first" })
    .getByRole("listitem");

  try {
    // One failure does not confirm an incident even when the duration has elapsed.
    submit([["fail", 125]]);
    await page.goto("/");
    await expect(hero.getByRole("status")).toHaveText("OK");
    await expect(counts.getByRole("listitem").filter({ hasText: "Pending" })).toHaveText(
      /^1\s*Pending$/,
    );
    await expect(groupButton).toContainText("1 pending");
    await expect(groupButton.getByText("Pending", { exact: true })).toBeVisible();
    await expect(row.getByText("Pending", { exact: true })).toBeVisible();
    await expect(row.getByText("failing for 2 min")).toBeVisible();
    await expect(incident).toHaveCount(0);
    await filter.click();
    await expect(group).toBeHidden();
    await filter.click();
    await capture("phone-pending-board");

    await check.click();
    await expect(current).toContainText("Pending");
    await expect(current.getByText("failing for 2 min")).toBeVisible();
    await expect(recent.first()).toHaveText("Warning");
    await expect(page.getByText("Minimum failure duration override")).toBeVisible();
    await capture("phone-pending-detail");

    // Confirm three incidents, with two OK samples spanning recovery between opens.
    submit([
      ["fail", 110],
      ["ok", 109],
      ["ok", 106],
      ["fail", 105],
      ["fail", 104],
      ["ok", 103],
      ["ok", 100],
      ["fail", 99],
      ["fail", 98],
    ]);
    await page.goto("/");
    await expect(hero.getByRole("status")).toHaveText("Flapping");
    await expect(incident).toBeVisible();
    await expect(counts.getByRole("listitem").filter({ hasText: "Flapping" })).toHaveText(
      /^1\s*Flapping$/,
    );
    await expect(counts.getByRole("listitem").filter({ hasText: "Pending" })).toHaveText(
      /^0\s*Pending$/,
    );
    await expect(groupButton).toContainText("1 flapping");
    await expect(groupButton.getByText("Flapping", { exact: true })).toBeVisible();
    await expect(row.getByText("Flapping", { exact: true })).toBeVisible();
    await expect(row.getByText("failing for", { exact: false })).toHaveCount(0);
    await capture("phone-flapping-board");
    await filter.click();
    await expect(group).toBeVisible();

    await check.click();
    await expect(current).toContainText("Flapping");
    await expect(recent.first()).toHaveText("Failed");
    await capture("phone-flapping-detail");
  } finally {
    submit([
      ["ok", 90],
      ["ok", 87],
    ]);
  }
});
