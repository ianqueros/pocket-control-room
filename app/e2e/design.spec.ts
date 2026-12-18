import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { devices, expect, test, type Page } from "@playwright/test";
import { theme } from "../src/theme/theme";
import { pullToRefresh } from "./pull-refresh";

const cwd = fileURLToPath(new URL("../../", import.meta.url));
const screenshots = fileURLToPath(new URL("./screenshots/", import.meta.url));
const probeState = process.env.POCKET_E2E_PROBE_STATE;
if (!probeState) throw new Error("Run Compose browser tests with bash app/e2e/run.sh");
const failureMarker = join(probeState, "fail");

function statusHero(page: Page) {
  return page.getByRole("region", { name: "Overall status" });
}

test.describe("responsive board", () => {
  test.beforeAll(async ({ request }) => {
    writeFileSync(failureMarker, "503\n");
    await expect
      .poll(
        async () => {
          const response = await request.get("/api/checks");
          const { groups } = await response.json();
          return groups.find((group: { name: string }) => group.name === "Test targets")?.status;
        },
        { timeout: 12_000 },
      )
      .toBe("fail");
  });

  test.afterAll(() => rmSync(failureMarker, { force: true }));

  for (const form of ["phone", "desktop"] as const) {
    for (const colorScheme of ["light", "dark"] as const) {
      test.describe(`${form} ${colorScheme}`, () => {
        const mobile = form === "phone";
        test.use({
          userAgent: devices[mobile ? "Pixel 7" : "Desktop Chrome"].userAgent,
          isMobile: mobile,
          hasTouch: mobile,
          deviceScaleFactor: 1,
          viewport: mobile ? { width: 390, height: 844 } : { width: 1280, height: 800 },
          colorScheme,
        });

        test("groups and the problem filter stay readable and remember choices", async ({
          page,
        }) => {
          await page.goto("/");
          const board = page.getByRole("region", { name: "Checks", exact: true });
          const failing = board.getByRole("region", { name: "Test targets" });
          const healthy = board.getByRole("region", { name: "Backups" });
          const failingButton = failing.getByRole("button");
          const filter = board.getByRole("button", { name: "Problems only" });
          const incidents = page.getByRole("region", { name: "Open incidents" });
          await expect(failingButton).toHaveAttribute("aria-expanded", "true");
          await expect(failing.getByRole("link", { name: "Local readiness" })).toBeVisible();
          await expect(healthy.getByRole("button")).toHaveAttribute("aria-expanded", "false");
          await expect(healthy.getByRole("link", { name: "Local backup" })).toBeHidden();
          await expect(incidents.getByRole("link", { name: "Local readiness" })).toBeVisible();
          // Incident badges end on the same line as group and check badges.
          const rights = await page
            .getByRole("region", { name: /^(Checks|Open incidents)$/ })
            .getByTestId("status-badge")
            .evaluateAll((badges) => badges.map((badge) => badge.getBoundingClientRect().right));
          expect(await incidents.getByTestId("status-badge").count()).toBeGreaterThan(0);
          expect(rights.length).toBeGreaterThan(3);
          expect(Math.max(...rights) - Math.min(...rights)).toBeLessThanOrEqual(1);
          await expect(page).toHaveTitle(/^\([1-9]\d*\) Pocket$/);
          await expect(statusHero(page).getByRole("list", { name: "Check counts" })).toBeVisible();
          const background = theme.schemes[colorScheme].background.match(/[0-9a-f]{2}/gi)!;
          await expect(page.locator(":root")).toHaveCSS("color-scheme", colorScheme);
          await expect(page.locator("body")).toHaveCSS(
            "background-color",
            `rgb(${background.map((hex) => Number.parseInt(hex, 16)).join(", ")})`,
          );
          expect(
            await page.evaluate(async () => {
              const [face] = await document.fonts.load('16px "Pocket Symbols"', "\ue86c");
              return face?.status;
            }),
          ).toBe("loaded");
          expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
            page.viewportSize()?.width,
          );
          expect((await failingButton.boundingBox())?.height).toBeGreaterThanOrEqual(44);
          await page.screenshot({
            path: join(screenshots, `${form}-${colorScheme}.png`),
            animations: "disabled",
          });

          await failingButton.focus();
          await page.keyboard.press("Enter");
          await expect(failingButton).toHaveAttribute("aria-expanded", "false");
          await filter.click();
          await expect(filter).toHaveAttribute("aria-pressed", "true");
          await expect(healthy).toBeHidden();
          await expect(failing).toBeVisible();
          await page.reload();
          await expect(failingButton).toHaveAttribute("aria-expanded", "false");
          await expect(filter).toHaveAttribute("aria-pressed", "true");
          await expect(healthy).toBeHidden();
          await filter.click();
          await expect(healthy.getByRole("button")).toHaveAttribute("aria-expanded", "false");
        });
      });
    }
  }
});

test("first load animates once and reload does not replay it", async ({ page }) => {
  await page.addInitScript(() => {
    const observed: string[] = [];
    Object.assign(window, { pocketAnimationNames: observed });
    document.addEventListener("animationstart", (event) => observed.push(event.animationName));
  });
  const animations = () =>
    page.evaluate(
      () => (window as Window & { pocketAnimationNames?: string[] }).pocketAnimationNames,
    );
  await page.goto("/");
  await expect
    .poll(animations)
    .toEqual(expect.arrayContaining(["pocket-signal-in", "pocket-content-in"]));
  await expect(page.getByRole("main")).toHaveCSS("animation-name", "none");
  await page.reload();
  await expect(statusHero(page).getByRole("list", { name: "Check counts" })).toBeVisible();
  await expect(page.getByRole("main")).toHaveCSS("animation-name", "none");
  expect(await animations()).toEqual([]);
});

test("reduced motion starts the board with no entrance animation", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await expect(statusHero(page)).toHaveCSS("animation-name", "none");
  await expect(page.getByRole("main")).toHaveCSS("animation-name", "none");
  await expect(statusHero(page).getByRole("list", { name: "Check counts" })).toBeVisible();
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
});

test("touch hold reveals the exact time and pulling down refreshes live data", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const time = statusHero(page).locator("time");
  await expect(time).toBeVisible();
  const exact = await time.getAttribute("title");
  expect(exact).toBeTruthy();
  const rect = (await time.boundingBox())!;
  const client = await page.context().newCDPSession(page);
  await client.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }],
  });
  await expect(time.getByText(exact!, { exact: true })).toBeVisible();
  await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });

  const next = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/checks",
  );
  await client.send("Input.dispatchTouchEvent", {
    type: "touchStart",
    touchPoints: [{ x: 345, y: 40 }],
  });
  await client.send("Input.dispatchTouchEvent", {
    type: "touchMove",
    touchPoints: [{ x: 345, y: 140 }],
  });
  await expect(page.getByText("Release to refresh", { exact: true })).toBeVisible();
  await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  expect((await next).ok()).toBe(true);
});

test("a stopped server leaves the board offline with live age and last known checks", async ({
  page,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const hero = statusHero(page);
  const time = hero.locator("time");
  const group = page.getByRole("region", { name: "Backups" });
  await expect(group.getByRole("button")).toBeVisible();
  const at = (await time.getAttribute("datetime"))!;
  const liveCounts = hero.getByRole("list", { name: "Check counts", exact: true });
  const counts = await liveCounts.innerText();
  execFileSync("docker", ["compose", "stop", "-t", "2", "server"], {
    cwd,
    stdio: "pipe",
    timeout: 12_000,
  });
  try {
    await pullToRefresh(page);
    await expect(hero.getByRole("status")).toHaveText("Offline");
    await expect(hero.getByText(/Showing last known data/)).toBeVisible();
    await expect(hero.getByRole("list", { name: "Last known check counts" })).toHaveText(counts, {
      useInnerText: true,
    });
    await expect(group.getByRole("button")).toBeVisible();
    await expect(time).toHaveAttribute("datetime", at);
    const age = time.locator(".relative-time-age");
    await expect(age).toHaveText(/^\d+ s ago$/);
    const before = Number.parseInt(await age.innerText());
    await expect.poll(async () => Number.parseInt(await age.innerText())).toBeGreaterThan(before);
    await page.screenshot({
      path: join(screenshots, "phone-offline.png"),
      animations: "disabled",
      scale: "css",
    });
  } finally {
    execFileSync("docker", ["compose", "start", "server"], { cwd, stdio: "pipe", timeout: 12_000 });
  }
  await expect(async () => {
    await pullToRefresh(page);
    await expect(liveCounts).toBeVisible({ timeout: 800 });
  }).toPass({ timeout: 10_000 });
  await expect(time).not.toHaveAttribute("datetime", at);
});
