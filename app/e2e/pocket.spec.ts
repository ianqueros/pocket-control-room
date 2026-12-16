import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, test, type Page } from "@playwright/test";
import { pullToRefresh } from "./pull-refresh";

const cwd = fileURLToPath(new URL("../../", import.meta.url));

function compose(command: "start" | "stop", service: "db" | "tasks") {
  const args = command === "stop" ? ["stop", "-t", "2", service] : ["start", service];
  execFileSync("docker", ["compose", ...args], { cwd, stdio: "pipe", timeout: 15_000 });
}

function service(page: Page, name: string) {
  return page.getByText(name, { exact: true }).locator("..");
}

test("owner can open Pocket and follow a result to another task's brief", async ({
  page,
  baseURL,
}) => {
  // Use an independent HTTP client: the Playwright project supplies the owner header.
  for (const path of ["/", "/manifest.webmanifest", "/api/health", "/api/tasks"]) {
    const url = new URL(path, baseURL);
    expect((await fetch(url)).status, path).toBe(403);
    expect(
      (await fetch(url, { headers: { "Tailscale-User-Login": "wrong@example.invalid" } })).status,
      path,
    ).toBe(403);
  }

  await page.goto("/");
  await expect(page.getByRole("heading", { name: "System status" })).toBeVisible();
  for (const name of ["Server", "Database", "Tasks service"]) {
    await expect(service(page, name)).toContainText("Available");
  }
  await expect(page.getByRole("heading", { name: "Ready tasks" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(
    await page.evaluate(() => document.documentElement.clientWidth),
  );
  await expect(page.getByRole("link", { name: "Waiting task" })).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Closed task" })).toHaveCount(0);
  const manifestLink = page.locator('link[rel="manifest"]');
  await expect(manifestLink).toHaveAttribute("href", "/manifest.webmanifest");
  const manifestResponse = await page.request.get("/manifest.webmanifest");
  expect(manifestResponse.ok()).toBe(true);
  const manifest = await manifestResponse.json();
  expect(manifest).toMatchObject({ short_name: "Pocket", start_url: "/", display: "standalone" });
  for (const size of ["192x192", "512x512"]) {
    const icon = (manifest.icons as { sizes: string; src: string }[]).find(
      (entry) => entry.sizes === size,
    );
    expect(icon, `manifest includes a ${size} icon`).toBeDefined();
    expect((await page.request.get(icon!.src)).ok()).toBe(true);
  }

  await page.getByRole("link", { name: "Alpha review" }).click();
  await expect(page.getByText("The first result is ready.", { exact: false })).toBeVisible();
  await expect(page.locator("script", { hasText: "Unsafe" })).toHaveCount(0);
  await page.getByRole("link", { name: "completed brief" }).click();
  await expect(page).toHaveURL(/\/tasks\/closed\?view=brief#notes$/);
  await expect(page.getByRole("heading", { name: "Notes" })).toBeVisible();
  await expect(page.getByText("These are the archived notes.")).toBeVisible();
  await page.getByRole("link", { name: "Result", exact: true }).click();
  await expect(page.getByText("This result is archived.")).toBeVisible();
});

test("status views show brief-only and skipped files without mixing task statuses", async ({
  page,
}) => {
  await page.goto("/tasks");
  await expect(page.getByRole("link", { name: "Waiting task" })).toBeVisible();
  await expect(page.getByText("Bad_Name.md")).toBeVisible();
  await page.getByRole("link", { name: "Waiting task" }).click();
  await expect(page.getByText("No result yet.", { exact: true })).toBeVisible();
  await page.goto("/tasks?view=completed");
  await expect(page.getByRole("link", { name: "Closed task" })).toBeVisible();
  await expect(page.getByRole("link", { name: "Waiting task" })).toHaveCount(0);
  await page.getByRole("link", { name: "Backlog" }).click();
  await expect(page.getByRole("link", { name: "Later task" })).toBeVisible();
});

test("outages distinguish tasks and database and label last good task data before recovery", async ({
  page,
}) => {
  await page.goto("/");
  const tasks = service(page, "Tasks service");
  const database = service(page, "Database");
  await expect(tasks).toContainText("Available");
  await expect(database).toContainText("Available");
  await expect(page.getByRole("link", { name: "Alpha review" })).toBeVisible();
  const lastGood = await tasks.locator("time").getAttribute("datetime");
  expect(lastGood).toBeTruthy();

  compose("stop", "tasks");
  try {
    await pullToRefresh(page);
    await expect(tasks).toContainText("Unavailable");
    await expect(tasks.locator("time")).toHaveAttribute("datetime", lastGood!);
    await expect(database).toContainText("Available");
    await expect(
      page.getByText("Tasks service unavailable. Showing last good data."),
    ).toBeVisible();
    await expect(page.getByRole("link", { name: "Alpha review" })).toBeVisible();
  } finally {
    compose("start", "tasks");
  }
  await expect(async () => {
    await pullToRefresh(page);
    await expect(tasks).toContainText("Available", { timeout: 750 });
  }).toPass({ timeout: 10_000 });
  await expect(page.getByText("Tasks service unavailable. Showing last good data.")).toHaveCount(0);

  compose("stop", "db");
  try {
    await pullToRefresh(page);
    await expect(database).toContainText("Unavailable");
    await expect(database.locator("time")).toBeVisible();
    await expect(service(page, "Server")).toContainText("Available");
    await expect(tasks).toContainText("Available");
  } finally {
    compose("start", "db");
  }
  await expect(async () => {
    await pullToRefresh(page);
    await expect(database).toContainText("Available", { timeout: 750 });
  }).toPass({ timeout: 10_000 });
});

test("every page shows the same bottom panel without a Refresh button", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  const main = page.getByRole("navigation", { name: "Main" });
  let reference: { name: string; x: number; y: number; width: number; height: number }[] | null =
    null;
  for (const path of ["/", "/tasks", "/tasks/alpha", "/agents", "/tasks/missing"]) {
    await page.goto(path);
    await expect(main).toBeVisible();
    await expect(page.getByRole("button", { name: "Refresh" })).toHaveCount(0);
    await expect(main.getByRole("link")).toHaveText(["Home", "Tasks", "Agents"]);
    const boxes = [];
    for (const link of await main.getByRole("link").all()) {
      const box = (await link.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      boxes.push({ name: (await link.innerText()).trim(), ...box });
    }
    reference ??= boxes;
    expect(boxes).toEqual(reference);
  }
});
