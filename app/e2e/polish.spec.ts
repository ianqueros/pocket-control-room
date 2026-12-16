import { request as httpRequest } from "node:http";
import { fileURLToPath } from "node:url";
import { expect, test, type Locator } from "@playwright/test";

const screenshot = (name: string) =>
  fileURLToPath(new URL(`./screenshots/${name}.png`, import.meta.url));

async function box(locator: Locator) {
  const rect = await locator.boundingBox();
  if (!rect) throw new Error("Element has no box");
  return rect;
}

/** Sends a GET with the path exactly as given; fetch clients resolve dot segments first. */
function rawGet(baseURL: string, path: string) {
  const { hostname, port } = new URL(baseURL);
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  const req = httpRequest(
    { hostname, port, path, headers: { "Tailscale-User-Login": process.env.POCKET_OWNER_LOGIN } },
    (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    },
  );
  req.on("error", reject);
  req.end();
  return promise;
}

for (const viewport of [
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
]) {
  test(`status badges share one column and sit centered in their rows at ${viewport.width} px`, async ({
    page,
  }) => {
    await page.setViewportSize(viewport);
    await page.goto("/");
    const board = page.getByRole("region", { name: "Checks", exact: true });
    for (const name of ["vps", "Backups"]) {
      const button = board.getByRole("region", { name }).getByRole("button").first();
      if ((await button.getAttribute("aria-expanded")) === "false") await button.click();
    }
    const vps = board.getByRole("region", { name: "vps" });
    await expect(vps.getByRole("listitem")).toHaveCount(2);

    // Group headers have the arrow, check rows do not. Incident rows: see design.spec.ts.
    const badges = board.getByTestId("status-badge");
    const rights: number[] = [];
    for (const badge of await badges.all()) {
      const rect = await box(badge);
      rights.push(rect.x + rect.width);
      const row = badge.locator("xpath=ancestor::*[self::button or self::li][1]");
      const rowRect = await box(row);
      expect(Math.abs(rect.y + rect.height / 2 - (rowRect.y + rowRect.height / 2))).toBeLessThan(1);
    }
    expect(await vps.getByRole("listitem").getByTestId("status-badge").count()).toBe(2);
    expect(rights.length).toBeGreaterThan(4);
    expect(Math.max(...rights) - Math.min(...rights)).toBeLessThanOrEqual(1);
  });
}

test("check groups show their app icons and keep font icons for the others", async ({ page }) => {
  await page.goto("/");
  const board = page.getByRole("region", { name: "Checks", exact: true });
  for (const [name, src] of [
    ["Acme", "/brand/acme.svg"],
    ["Globex", "/brand/globex.svg"],
    ["Initech", "/brand/initech.svg"],
    ["Pocket", "/icons/pocket.svg"],
  ] as const) {
    const icon = board.getByRole("region", { name }).getByTestId("group-icon").locator("img");
    await expect(icon, name).toBeVisible();
    await expect(icon, name).toHaveAttribute("src", src);
    await expect
      .poll(() => icon.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth), {
        message: name,
      })
      .toBeGreaterThan(0);
    // The whole mark stays inside its tile.
    const tile = await box(icon.locator(".."));
    const mark = await box(icon);
    expect(mark.y, name).toBeGreaterThanOrEqual(tile.y - 0.5);
    expect(mark.y + mark.height, name).toBeLessThanOrEqual(tile.y + tile.height + 0.5);
  }
  for (const name of ["vps", "Backups"]) {
    const icon = board.getByRole("region", { name }).getByTestId("group-icon");
    await expect(icon.locator("img")).toHaveCount(0);
    await expect(icon.locator(".material-icon")).toBeVisible();
  }
  // The hero keeps its accent gradients over the panel background.
  await expect(page.getByRole("region", { name: "Overall status" })).toHaveCSS(
    "background-image",
    /gradient/,
  );
});

test("keyboard focus stays clear of the phone navigation bar @webkit", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  const board = page.getByRole("region", { name: "Checks", exact: true });
  for (const name of ["vps", "Backups", "Policy target"]) {
    const button = board.getByRole("region", { name }).getByRole("button").first();
    if ((await button.getAttribute("aria-expanded")) === "false") await button.click();
  }
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.locator("#main-content").focus();
  const navTop = (await box(page.locator(".site-header"))).y;
  let checked = 0;
  // Walk the page once: stop when focus leaves the main content after visiting it.
  for (let step = 0; step < 80; step++) {
    await page.keyboard.press("Tab");
    // WebKit scrolls to the focused element a frame later; measure after two frames.
    const rect = await page.evaluate(async () => {
      for (let frame = 0; frame < 2; frame++) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
      }
      const focused = document.activeElement;
      if (!focused?.closest("#main-content") || focused.id === "main-content") return null;
      const { top, bottom } = focused.getBoundingClientRect();
      return { top, bottom, label: focused.textContent?.trim().slice(0, 40) };
    });
    if (!rect) {
      if (checked > 0) break;
      continue;
    }
    checked += 1;
    expect(rect.bottom, rect.label).toBeLessThanOrEqual(navTop + 0.5);
    expect(rect.top, rect.label).toBeGreaterThanOrEqual(-0.5);
  }
  expect(checked).toBeGreaterThan(20);
});

test("the task reader draws Mermaid diagrams and task images without outside requests @webkit", async ({
  page,
  baseURL,
}) => {
  const requests: string[] = [];
  const errors: string[] = [];
  page.on("request", (request) => requests.push(request.url()));
  page.on("console", (message) => {
    if (message.type() === "error") errors.push(message.text());
  });
  page.on("pageerror", (error) => errors.push(error.message));
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/tasks/diagrams");
  await expect(page.locator("#task-title")).toHaveText("Diagram task");

  const diagram = page.locator('figure[data-diagram="image"] img');
  await expect(diagram).toBeVisible({ timeout: 15_000 });
  await expect(diagram).toHaveAttribute("src", /^blob:/);
  // The page policy blocks fetch() of the blob, so read the drawn diagram back from a canvas.
  const drawn = await diagram.evaluate(async (img: HTMLImageElement) => {
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = img.naturalWidth;
    canvas.height = img.naturalHeight;
    const context = canvas.getContext("2d")!;
    context.drawImage(img, 0, 0);
    const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
    const colors = new Set<number>();
    for (let i = 0; i < data.length; i += 4) {
      if (data[i + 3]! > 0) colors.add((data[i]! << 16) | (data[i + 1]! << 8) | data[i + 2]!);
    }
    return { width: img.naturalWidth, height: img.naturalHeight, colors: colors.size };
  });
  expect(drawn.width).toBeGreaterThan(100);
  expect(drawn.height).toBeGreaterThan(20);
  // Node fill, borders, edges and label text.
  expect(drawn.colors).toBeGreaterThan(3);

  const broken = page.locator('figure[data-diagram="error"]');
  await expect(broken.getByText(/^Diagram did not render: .+/)).toBeVisible();
  await expect(broken.locator("pre")).toHaveText(/flowchart LR\s+Broken -->/);

  const markdown = page.locator(".markdown");
  const image = markdown.locator("a.task-image img");
  await expect(image).toHaveAttribute("src", "/api/task-images/completed/images/wide.png");
  await expect(image).toHaveAttribute("alt", "Wide chart");
  await expect
    .poll(() => image.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth))
    .toBe(1600);
  expect((await box(image)).width).toBeLessThanOrEqual((await box(markdown)).width);

  const remote = markdown.getByRole("link", {
    name: "https://images.example.invalid/remote.png",
  });
  await expect(remote).toHaveAttribute("href", "https://images.example.invalid/remote.png");
  await expect(markdown).toContainText("Remote chart (external image:");
  await expect(markdown.locator('img[src*="example.invalid"]')).toHaveCount(0);

  await image.click();
  const dialog = page.getByRole("dialog", { name: "Wide chart" });
  await expect(dialog).toBeVisible();
  const full = dialog.locator("img");
  await expect.poll(async () => (await box(full)).width).toBe(1600);
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();

  const origin = new URL(baseURL!).origin;
  expect(
    requests.filter((url) => !url.startsWith("blob:") && new URL(url).origin !== origin),
  ).toEqual([]);
  expect(errors).toEqual([]);
  // Last: in WebKit, Playwright's screenshot injects a stylesheet that the page CSP refuses.
  await page.screenshot({
    path: screenshot(`phone-task-reader-${test.info().project.name}`),
    animations: "disabled",
  });
});

test("task images refuse paths outside the tasks folder and non-image files", async ({
  request,
  baseURL,
}) => {
  const image = await request.get("/api/task-images/completed/images/wide.png");
  expect(image.status()).toBe(200);
  expect(image.headers()["content-type"]).toBe("image/png");
  expect(image.headers()["content-security-policy"]).toContain("sandbox");
  for (const path of [
    "/api/task-images/doing/diagrams.md",
    "/api/task-images/completed/images/missing.png",
    "/api/task-images/%2e%2e/etc/passwd.png",
    "/api/task-images/completed/..%2f..%2fetc%2fpasswd.png",
  ]) {
    expect((await request.get(path)).status(), path).toBe(404);
  }
  // The gateway refuses dot segments before URL parsing can resolve them into an image path.
  for (const path of [
    "/api/task-images/doing/../completed/images/wide.png",
    "/api/task-images/doing/%2e%2e/completed/images/wide.png",
    "/api/task-images/doing/%2E%2E%2Fcompleted/images/wide.png",
    "/api/task-images/./completed/images/wide.png",
    "/api/task-images/completed/%2e/images/wide.png",
    "/api/task-images/doing\\..\\completed/images/wide.png",
    "/api/x/../task-images/completed/images/wide.png",
  ]) {
    expect(await rawGet(baseURL!, path), path).toBe(404);
  }
  expect(await rawGet(baseURL!, "/api/task-images/completed/images/wide.png")).toBe(200);
});
