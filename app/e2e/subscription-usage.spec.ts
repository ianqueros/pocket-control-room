import { devices, expect, test } from "@playwright/test";

const sampleTime = 1_800_000_000_000;
const minute = 60_000;
const section = "Subscription usage";

for (const device of ["phone", "desktop"] as const) {
  for (const colorScheme of ["light", "dark"] as const) {
    test.describe(`${device} ${colorScheme}`, () => {
      const mobile = device === "phone";
      test.use({
        userAgent: devices[mobile ? "Pixel 7" : "Desktop Chrome"].userAgent,
        isMobile: mobile,
        hasTouch: mobile,
        deviceScaleFactor: 1,
        viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
        colorScheme,
      });

      test("dashboard shows provider usage, resets and freshness", async ({ page }, testInfo) => {
        await page.clock.setFixedTime(new Date(sampleTime));
        await page.goto("/");
        const usage = page.getByRole("region", { name: section });
        const claude = usage.getByRole("article", { name: "Claude" });
        const codex = usage.getByRole("article", { name: "Codex" });
        await expect(claude.getByText("Max", { exact: true })).toBeVisible();
        await expect(claude.getByRole("progressbar", { name: "5-hour usage" })).toHaveJSProperty(
          "value",
          42,
        );
        await expect(claude.getByText("Resets in 10m")).toBeVisible();
        await expect(claude.getByText("Normal", { exact: true })).toBeVisible();
        await expect(claude.getByText("70% used")).toBeVisible();
        await expect(claude.getByText("Warning", { exact: true })).toBeVisible();
        await expect(claude.getByText("Saved resets: 2")).toBeVisible();
        await expect(codex.getByText("Pro", { exact: true })).toBeVisible();
        await expect(codex.getByText("90% used")).toBeVisible();
        await expect(codex.getByText("Critical", { exact: true })).toBeVisible();
        await expect(codex.getByText("89% used")).toBeVisible();
        await expect(codex.getByText("Warning", { exact: true })).toBeVisible();
        await expect(codex.getByText("Saved resets: 0")).toBeVisible();
        await expect(codex.locator("time")).toHaveAttribute(
          "datetime",
          new Date(sampleTime - 2 * minute).toISOString(),
        );
        await expect(page.locator(":root")).toHaveCSS("color-scheme", colorScheme);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
          page.viewportSize()?.width,
        );
        const [left, right] = await Promise.all([claude.boundingBox(), codex.boundingBox()]);
        expect(left).not.toBeNull();
        expect(right).not.toBeNull();
        if (mobile) expect(right!.y).toBeGreaterThanOrEqual(left!.y + left!.height);
        else expect(right!.x).toBeGreaterThanOrEqual(left!.x + left!.width);
        await usage.screenshot({
          path: testInfo.outputPath(`usage-${device}-${colorScheme}.png`),
          animations: "disabled",
        });
      });
    });
  }
}

test("elapsed resets, stale provider snapshots, and offline usage remain distinguishable", async ({
  page,
}, testInfo) => {
  await page.clock.install({ time: new Date(sampleTime + 11 * minute) });
  await page.goto("/");
  const usage = page.getByRole("region", { name: section });
  const claude = usage.getByRole("article", { name: "Claude" });
  await expect(claude.getByText("Reset time passed")).toBeVisible();
  await expect(claude.getByText("Stale", { exact: true })).toBeVisible();
  await expect(usage.getByText("Stale data")).toHaveCount(0);
  await page.clock.fastForward(4 * minute);
  await expect(usage.getByText("Stale data")).toHaveCount(2);
  await expect(claude.getByText("42% used")).toBeVisible();
  await usage.screenshot({ path: testInfo.outputPath("usage-stale.png"), animations: "disabled" });

  await page.clock.setFixedTime(new Date(sampleTime));
  await page.reload();
  await expect(claude.getByText("Normal", { exact: true })).toBeVisible();
  await page.context().setOffline(true);
  await expect(usage.getByText("Stale data")).toHaveCount(2);
  await expect(claude.getByText("42% used")).toBeVisible();
});
