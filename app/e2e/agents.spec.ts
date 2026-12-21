import { readFileSync } from "node:fs";
import { expect, test, type Page, type Route } from "@playwright/test";
import type {
  Agent,
  MessagesPage,
  PasswordPrompt,
  PromptRequest,
} from "../src/modules/agents/agents-api";

const primary = "wA:p1";
const secondary = "wB:p2";
const firstUpload = "a".repeat(32);
const secondUpload = "b".repeat(32);
const beforeSession = "session-before";
const afterSession = "session-after";
const pendingSession = "session-pending";
const api = /\/api\/agents(?:[/?]|$)/;
const keyStorage = "pocket-agents-key";
const recentStorage = "pocket-agents-recent";
const testKey = "a".repeat(52);
const panePath = (pane: string) => `/agents/${encodeURIComponent(pane)}`;
const endpoint = (pane: string) => `/api/agents/${pane}/messages`;
const png = readFileSync(new URL("./fixtures/wide.png", import.meta.url));

const primaryAgent: Agent = {
  pane_id: primary,
  workspace_id: "wA",
  workspace: "Core workspace",
  tab_id: "wA:t1",
  tab: "Implementation tab",
  name: "Core agent",
  title: "Pocket API",
  status: "working",
  cwd: "/workspace/core",
  session_id: beforeSession,
  preview: "Latest agent preview",
  password_prompt: false,
  draft_check: true,
};
const secondaryAgent: Agent = {
  ...primaryAgent,
  pane_id: secondary,
  workspace_id: "wB",
  workspace: "Review workspace",
  name: "Review agent",
  tab_id: "wB:t1",
  tab: "Review tab",
  status: "idle",
  session_id: pendingSession,
};
const agents = [primaryAgent, secondaryAgent];
const primaryThread = {
  workspace: primaryAgent.workspace,
  name: primaryAgent.name,
  status: primaryAgent.status,
  draft_check: true,
};

function emptyPage({ session_id, workspace, name, status, draft_check }: Agent): MessagesPage {
  return { session_id, workspace, name, status, draft_check, messages: [] };
}

const latestBefore: MessagesPage = {
  ...primaryThread,
  session_id: beforeSession,
  next_before: "question",
  messages: [
    { id: "question", role: "user", timestamp: "", text: "What changed?" },
    {
      id: "answer",
      role: "assistant",
      timestamp: "",
      text: "**Build passed.**\n\n![Remote](https://invalid.example/never.png)",
    },
  ],
};
const latestAfter: MessagesPage = {
  ...primaryThread,
  session_id: afterSession,
  messages: [{ id: "fresh", role: "assistant", timestamp: "", text: "New session loaded." }],
};

async function seedKey(page: Page) {
  await page.addInitScript(
    ({ name, key }) => {
      localStorage.setItem(name, key);
    },
    { name: keyStorage, key: testKey },
  );
}

async function rejectInvalidKey(route: Route, expected = testKey) {
  if ((await route.request().headerValue("authorization")) === `Bearer ${expected}`) return false;
  await route.fulfill({ status: 401, json: { error: "Unauthorized" } });
  return true;
}

// Stub only the workstation conversation, which requires a live omp pane outside Compose.
test("wide agent tables keep their position across polling and new messages @webkit", async ({
  page,
  browserName,
}) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await seedKey(page);
  const headings = Array.from({ length: 9 }, (_, index) => `Fixture_Column_${index + 1}`);
  const markdown = [
    `| ${headings.join(" | ")} |`,
    `| ${headings.map(() => "---").join(" | ")} |`,
    `| ${headings.map(() => "passed").join(" | ")} |`,
  ].join("\n");
  const messages: MessagesPage["messages"] = [
    { id: "table", role: "assistant", timestamp: "", text: markdown },
  ];
  const thread: Omit<MessagesPage, "messages"> = {
    ...primaryThread,
    session_id: beforeSession,
  };
  await page.route(api, async (route) => {
    if (await rejectInvalidKey(route)) return;
    const path = decodeURIComponent(new URL(route.request().url()).pathname);
    if (path === endpoint(primary)) return route.fulfill({ json: { ...thread, messages } });
    return route.fulfill({ status: 404 });
  });

  await page.goto(panePath(primary));
  const table = page.getByRole("table");
  await expect(table.getByRole("columnheader", { name: "Fixture_Column_9" })).toBeAttached();
  await expect(page.getByRole("status", { name: "Agent is working" })).toBeVisible();
  const position = await table.evaluate((element) => {
    element.scrollLeft = element.scrollWidth;
    return element.scrollLeft;
  });
  expect(position).toBeGreaterThan(200);

  const poll = page.waitForResponse(
    (response) => decodeURIComponent(new URL(response.url()).pathname) === endpoint(primary),
  );
  // Make the poll visibly commit without changing the assistant's table.
  thread.status = "idle";
  await poll;
  await expect(page.getByRole("status", { name: "Agent is working" })).toHaveCount(0);
  expect(await table.evaluate((element) => element.scrollLeft)).toBe(position);

  messages.push({ id: "next", role: "assistant", timestamp: "", text: "Another report arrived." });
  await expect(page.getByText("Another report arrived.")).toBeVisible();
  expect(await table.evaluate((element) => element.scrollLeft)).toBe(position);

  // Playwright only supports wheel input on Chromium under mobile emulation.
  if (browserName === "chromium") {
    await table.hover();
    await page.mouse.wheel(-position * 2, 0);
    await expect.poll(() => table.evaluate((element) => element.scrollLeft)).toBe(0);
  }
});

// Only the future Tailscale mount is stubbed. HTML and other APIs use the real test gateway.
test("agent composer retains files and drafts across navigation and conflicts @webkit", async ({
  page,
}, testInfo) => {
  let current = latestBefore;
  const uploads: string[] = [];
  const submissions: PromptRequest[] = [];
  const pendingSubmissions: PromptRequest[] = [];
  const olderRequests: string[] = [];
  await seedKey(page);
  await page.route(api, async (route) => {
    if (await rejectInvalidKey(route)) return;
    const req = route.request();
    const url = new URL(req.url());
    const path = decodeURIComponent(url.pathname);
    if (path === "/api/agents") return route.fulfill({ json: { agents } });
    if (path === "/api/agents/password-prompts") return route.fulfill({ json: { prompts: [] } });
    if (path === endpoint(primary)) {
      const before = url.searchParams.get("before");
      if (before === null) return route.fulfill({ json: current });
      olderRequests.push(before);
      return route.fulfill({
        json: {
          ...primaryThread,
          session_id: beforeSession,
          messages: [{ id: "intro", role: "assistant", timestamp: "", text: "An older message." }],
        },
      });
    }
    if (path === endpoint(secondary)) return route.fulfill({ json: emptyPage(secondaryAgent) });
    if (path === "/api/agents/uploads") {
      expect(req.method()).toBe("POST");
      expect(req.headers()["x-pocket-intent"]).toBe("upload-image");
      expect(req.headers()["content-type"]).toBe("image/png");
      // WebKit's interception API does not expose bodies backed by a File.
      if (testInfo.project.name === "chromium") expect(req.postDataBuffer()).toEqual(png);
      // Give each upload a stable fixture ID; their completion order is not significant.
      const id = uploads.length === 0 ? firstUpload : secondUpload;
      uploads.push(id);
      return route.fulfill({ status: 201, json: { upload_id: id } });
    }
    if (path === `/api/agents/${secondary}/prompt`) {
      expect(req.method()).toBe("POST");
      expect(req.headers()["x-pocket-intent"]).toBe("send-prompt");
      pendingSubmissions.push(req.postDataJSON());
      return route.fulfill({ status: 204 });
    }
    if (path === `/api/agents/${primary}/prompt`) {
      expect(req.method()).toBe("POST");
      expect(req.headers()["x-pocket-intent"]).toBe("send-prompt");
      expect(req.headers()["content-type"]).toContain("application/json");
      submissions.push(req.postDataJSON());
      switch (submissions.length) {
        case 1:
          current = latestAfter;
          return route.fulfill({
            status: 409,
            json: { error: "Session changed", code: "session_changed" },
          });
        case 2:
          return route.fulfill({ status: 409, json: { error: "Blocked", code: "agent_blocked" } });
        case 3:
          return route.fulfill({ status: 503, json: { error: "Unavailable" } });
        default:
          return route.fulfill({ status: 204 });
      }
    }
    return route.fulfill({ status: 404 });
  });

  expect((await page.request.get("/api/agents")).status()).toBe(404);
  expect((await page.request.get(panePath(primary))).headers()["content-type"]).toContain(
    "text/html",
  );
  await page.goto("/agents");
  const coreLink = page.getByRole("link", { name: /Core agent/ });
  const reviewLink = page.getByRole("link", { name: /Review agent/ });
  await expect(coreLink).toContainText("Core workspace");
  await expect(reviewLink).toContainText("Review workspace");
  await expect(page.getByText("Latest agent preview").first()).toBeVisible();
  await expect(page.getByText("Implementation tab").first()).toBeVisible();
  await expect(page.getByText("Working", { exact: true })).toBeVisible();
  await coreLink.click();
  const thread = page.getByRole("region", { name: "Messages" });
  await expect(thread.locator("strong")).toHaveText("Build passed.");
  await expect(thread.getByText("You", { exact: true })).toBeVisible();
  await expect(thread.getByText("Assistant", { exact: true })).toBeVisible();
  await expect(thread.locator("img")).toHaveCount(0);
  await page.getByRole("button", { name: "Load older messages" }).click();
  await expect(thread.getByText("An older message.")).toBeVisible();
  expect(olderRequests).toEqual(["question"]);

  const composer = page.getByRole("textbox", { name: "Message" });
  const send = page.getByRole("button", { name: "Send", exact: true });
  const message = "/plan\nKeep this multiline draft";
  await composer.fill(message);
  await page
    .getByLabel("Images", { exact: true })
    .setInputFiles({ name: "keep.png", mimeType: "image/png", buffer: png });
  await expect(page.getByText("Attached", { exact: true })).toBeVisible();
  await page
    .getByLabel("Images", { exact: true })
    .setInputFiles({ name: "remove.png", mimeType: "image/png", buffer: png });
  await expect(page.getByText("Attached", { exact: true })).toHaveCount(2);
  await page.getByRole("button", { name: "Remove remove.png" }).click();
  const thumbnail = page.getByRole("list", { name: "Attachments" }).locator("img");
  await expect(thumbnail).toHaveCount(1);
  await expect
    .poll(() => thumbnail.evaluate((img: HTMLImageElement) => img.naturalWidth))
    .toBeGreaterThan(0);
  await expect(page.getByRole("button", { name: "Add images" })).toBeEnabled();
  await expect(thread.getByLabel("Agent is working")).toBeInViewport({ ratio: 1 });
  const box = await send.boundingBox();
  expect(box?.height).toBeGreaterThanOrEqual(44);
  expect(box?.width).toBeGreaterThanOrEqual(44);
  await page.screenshot({ path: testInfo.outputPath("agents-composer.png") });

  await page.getByRole("link", { name: "Back to Agents" }).click();
  await reviewLink.click();
  await expect(page.getByText("No messages yet.", { exact: true })).toBeVisible();
  await expect(composer).toHaveValue("");
  await composer.fill("Start the review");
  await send.click();
  await expect(page.getByText("Message sent.")).toBeVisible();
  await expect(composer).toHaveValue("");
  expect(pendingSubmissions).toEqual([
    { text: "Start the review", upload_ids: [], session_id: pendingSession },
  ]);
  await page.getByRole("link", { name: "Back to Agents" }).click();
  await coreLink.click();
  await expect(composer).toHaveValue(message);
  await expect(page.getByText("keep.png", { exact: true })).toBeVisible();
  await send.click();
  await expect(page.getByText(/Session changed/)).toBeVisible();
  await expect(page.getByText("New session loaded.")).toBeVisible();
  await expect(composer).toHaveValue(message);
  await send.click();
  await expect(page.getByText(/Answer at the keyboard/)).toBeVisible();
  await expect(composer).toHaveValue(message);
  await send.click();
  await expect(page.getByText(/Could not confirm delivery/)).toBeVisible();
  await expect(composer).toHaveValue(message);
  await send.click();
  await expect(page.getByText("Message sent.")).toBeVisible();
  await expect(composer).toHaveValue("");
  await expect(page.getByRole("list", { name: "Attachments" })).toHaveCount(0);
  expect(submissions).toEqual(
    [beforeSession, afterSession, afterSession, afterSession].map((session_id) => ({
      text: message,
      upload_ids: [firstUpload],
      session_id,
    })),
  );
  expect(
    await page.evaluate(
      async () => (await navigator.serviceWorker?.getRegistrations())?.length ?? 0,
    ),
  ).toBe(0);
});

test("replacing a pane session clears its old draft conflict without sending @webkit", async ({
  page,
}) => {
  let current = latestBefore;
  const submissions: PromptRequest[] = [];
  await seedKey(page);
  await page.route(api, async (route) => {
    if (await rejectInvalidKey(route)) return;
    const path = decodeURIComponent(new URL(route.request().url()).pathname);
    if (path === "/api/agents") return route.fulfill({ json: { agents } });
    if (path === "/api/agents/password-prompts") return route.fulfill({ json: { prompts: [] } });
    if (path === endpoint(primary)) return route.fulfill({ json: current });
    if (path !== `/api/agents/${primary}/prompt`) return route.fulfill({ status: 404 });
    submissions.push(route.request().postDataJSON());
    if (submissions.length > 1) return route.fulfill({ status: 204 });
    return route.fulfill({
      status: 409,
      json: {
        error: "Draft",
        code: "draft_present",
        draft: "Draft in the old session",
        draft_sha256: "c".repeat(64),
      },
    });
  });

  await page.goto(panePath(primary));
  const composer = page.getByRole("textbox", { name: "Message" });
  const send = page.getByRole("button", { name: "Send", exact: true });
  const append = page.getByRole("button", { name: "Append" });
  const text = "Keep my local draft";
  await composer.fill(text);
  await send.click();
  await expect(append).toBeVisible();

  current = latestAfter;
  await expect(page.getByText("New session loaded.")).toBeVisible();
  await expect(append).toHaveCount(0);
  await expect(composer).toHaveValue(text);
  await send.click();
  await expect(page.getByText("Message sent.")).toBeVisible();
  expect(submissions).toEqual(
    [beforeSession, afterSession].map((session_id) => ({ text, upload_ids: [], session_id })),
  );
});

test("agent composer shows an unsent omp draft and sends only after Overwrite, Append, or Cancel @webkit", async ({
  page,
}) => {
  const draft = "Unsent <b>omp</b> draft\nsecond line";
  const changedDraft = "Edited at the keyboard";
  const draftSum = "c".repeat(64);
  const changedSum = "d".repeat(64);
  const submissions: PromptRequest[] = [];
  let changeOnce = false;
  let sessionAvailable = true;
  await seedKey(page);
  await page.route(api, async (route) => {
    if (await rejectInvalidKey(route)) return;
    const req = route.request();
    const path = decodeURIComponent(new URL(req.url()).pathname);
    if (path === "/api/agents") return route.fulfill({ json: { agents } });
    if (path === "/api/agents/password-prompts") return route.fulfill({ json: { prompts: [] } });
    if (path === endpoint(primary))
      return sessionAvailable
        ? route.fulfill({ json: latestAfter })
        : route.fulfill({ status: 404 });
    if (path !== `/api/agents/${primary}/prompt`) return route.fulfill({ status: 404 });
    const body: PromptRequest = req.postDataJSON();
    submissions.push(body);
    const conflict = (code: string, text: string, sum: string) =>
      route.fulfill({
        status: 409,
        json: { error: "Draft", code, draft: text, draft_sha256: sum },
      });
    if (!body.draft_action) return conflict("draft_present", draft, draftSum);
    if (body.draft_action === "overwrite" && changeOnce) {
      changeOnce = false;
      return conflict("draft_changed", changedDraft, changedSum);
    }
    return route.fulfill({ status: 204 });
  });

  await page.goto(panePath(primary));
  await expect(page.getByText("New session loaded.")).toBeVisible();
  await expect(page.getByText(/Cannot see the composer/)).toHaveCount(0);
  const composer = page.getByRole("textbox", { name: "Message" });
  const send = page.getByRole("button", { name: "Send", exact: true });
  const panel = page.getByRole("region", { name: /already holds an unsent draft/ });
  const options = ["Overwrite", "Append", "Cancel"];

  // Losing the session blocks sending, but Cancel still unlocks the retained Pocket draft.
  await composer.fill("/help");
  await send.click();
  await expect(panel).toBeVisible();
  await expect(panel.locator("pre")).toHaveText(draft);
  await expect(panel.locator("b")).toHaveCount(0);
  for (const name of options) await expect(panel.getByRole("button", { name })).toBeVisible();
  await expect(composer).toBeDisabled();
  await expect(send).toBeDisabled();
  sessionAvailable = false;
  await expect(page.getByText("No conversation is available for this pane.")).toBeVisible();
  for (const name of ["Overwrite", "Append"])
    await expect(panel.getByRole("button", { name })).toBeDisabled();
  await panel.getByRole("button", { name: "Cancel" }).click();
  await expect(panel).toHaveCount(0);
  await expect(page.getByText(/Nothing was sent and the omp draft was not changed/)).toBeVisible();
  await expect(composer).toHaveValue("/help");
  await expect(composer).toBeEditable();
  await expect(send).toBeDisabled();
  expect(submissions).toHaveLength(1);

  // Append sends as before once the current session is available again.
  sessionAvailable = true;
  await send.click();
  await panel.getByRole("button", { name: "Append" }).click();
  await expect(page.getByText("Message sent.")).toBeVisible();
  await expect(composer).toHaveValue("");

  // Overwrite carries the hash it was shown. A draft that changed meanwhile asks again.
  changeOnce = true;
  await composer.fill("/new");
  await send.click();
  await panel.getByRole("button", { name: "Overwrite" }).click();
  const changed = page.getByRole("region", { name: /draft in the omp composer changed/ });
  await expect(changed.locator("pre")).toHaveText(changedDraft);
  await expect(composer).toHaveValue("/new");
  await expect(page.getByText("Message sent.")).toHaveCount(0);
  await changed.getByRole("button", { name: "Overwrite" }).click();
  await expect(page.getByText("Message sent.")).toBeVisible();
  await expect(composer).toHaveValue("");

  const base = { text: "/help", upload_ids: [], session_id: afterSession };
  expect(submissions).toEqual([
    base,
    base,
    { ...base, draft_action: "append" },
    { ...base, text: "/new" },
    { ...base, text: "/new", draft_action: "overwrite", draft_sha256: draftSum },
    { ...base, text: "/new", draft_action: "overwrite", draft_sha256: changedSum },
  ]);
});

test("composer warns when the omp session has no draft extension", async ({ page }) => {
  await seedKey(page);
  await page.route(api, async (route) => {
    if (await rejectInvalidKey(route)) return;
    const path = decodeURIComponent(new URL(route.request().url()).pathname);
    if (path === "/api/agents") return route.fulfill({ json: { agents } });
    if (path === endpoint(primary)) return route.fulfill({ json: latestAfter });
    if (path === endpoint(secondary)) {
      return route.fulfill({ json: emptyPage({ ...secondaryAgent, draft_check: false }) });
    }
    return route.fulfill({ status: 404 });
  });
  const warning = page.getByText(
    "Cannot see the composer; restart this omp session to enable the draft check.",
  );
  await page.goto(panePath(primary));
  await expect(page.getByText("New session loaded.")).toBeVisible();
  await expect(warning).toHaveCount(0);
  await page.goto(panePath(secondary));
  await expect(page.getByText("No messages yet.")).toBeVisible();
  await expect(warning).toBeVisible();
});

test("agent page never scrolls past the composer as the keyboard opens and closes @webkit", async ({
  page,
}) => {
  const messages = Array.from({ length: 12 }, (_, index) => ({
    id: `m${index}`,
    role: index % 2 ? ("assistant" as const) : ("user" as const),
    timestamp: "",
    text: `Message ${index}\n\n${"A long line of conversation text. ".repeat(12)}`,
  }));
  let uploads = 0;
  await seedKey(page);
  await page.route(api, async (route) => {
    if (await rejectInvalidKey(route)) return;
    const path = decodeURIComponent(new URL(route.request().url()).pathname);
    if (path === "/api/agents") return route.fulfill({ json: { agents } });
    if (path === "/api/agents/password-prompts") return route.fulfill({ json: { prompts: [] } });
    if (path === endpoint(primary)) return route.fulfill({ json: { ...latestAfter, messages } });
    if (path === "/api/agents/uploads") {
      const upload_id = String(++uploads).padStart(32, "a");
      return route.fulfill({ status: 201, json: { upload_id } });
    }
    return route.fulfill({ status: 404 });
  });
  await page.goto(panePath(primary));
  const composer = page.getByRole("textbox", { name: "Message" });
  await expect(composer).toBeVisible();
  const picker = page.getByLabel("Images", { exact: true });
  for (const name of ["one.png", "two.png", "three.png"]) {
    await picker.setInputFiles({ name, mimeType: "image/png", buffer: png });
  }
  await expect(page.getByText("Attached", { exact: true })).toHaveCount(3);
  await composer.fill("A longer draft\n".repeat(8));

  const measure = () =>
    page.evaluate(() => {
      const bounds = (selector: string) =>
        document.querySelector(selector)!.getBoundingClientRect();
      const main = document.getElementById("main-content")!;
      window.scrollTo(0, 100_000);
      const scrolledPage = window.scrollY;
      // Whatever the layout does when it cannot fit, scrolling must end at the composer.
      main.scrollTop = main.scrollHeight;
      return {
        viewport: window.innerHeight,
        documentHeight: document.scrollingElement!.scrollHeight,
        scrolledPage,
        gap: bounds(".site-header").top - bounds("form.panel").bottom,
        messages: bounds("[aria-label=Messages]").height,
      };
    });

  // The first-paint animation nudges the page by a few pixels; it is not part of this check.
  await expect(page.locator("#root")).not.toHaveClass(/landing/);
  const full = page.viewportSize()!;
  await composer.focus();
  // The keyboard takes most of the screen, then goes away again.
  for (const fraction of [1, 0.6, 0.45, 0.3, 0.45, 0.6, 1]) {
    await page.setViewportSize({ width: full.width, height: Math.round(full.height * fraction) });
    await expect
      .poll(() => page.evaluate(() => window.innerHeight))
      .toBe(Math.round(full.height * fraction));
    const layout = await measure();
    const at = `viewport ${layout.viewport}`;
    expect(layout.documentHeight, at).toBeLessThanOrEqual(layout.viewport);
    expect(layout.scrolledPage, at).toBe(0);
    // The composer ends just above the bottom navigation: no gap below it and no overlap.
    expect(layout.gap, at).toBeGreaterThanOrEqual(0);
    expect(layout.gap, at).toBeLessThanOrEqual(24);
    if (fraction === 1) expect(layout.messages, at).toBeGreaterThan(150);
  }
});

test("agent messages scroll by touch and a mid-list drag down does not refresh @webkit", async ({
  page,
  browserName,
}) => {
  const messages = Array.from({ length: 30 }, (_, index) => ({
    id: `m${index}`,
    role: index % 2 ? ("assistant" as const) : ("user" as const),
    timestamp: "",
    text: `Message ${index}\n\n${"A long line of conversation text. ".repeat(12)}`,
  }));
  let health = 0;
  await seedKey(page);
  await page.route(/\/api\/health(?:[/?]|$)/, (route) => {
    health += 1;
    return route.fallback();
  });
  await page.route(api, async (route) => {
    if (await rejectInvalidKey(route)) return;
    const path = decodeURIComponent(new URL(route.request().url()).pathname);
    if (path === "/api/agents") return route.fulfill({ json: { agents } });
    if (path === "/api/agents/password-prompts") return route.fulfill({ json: { prompts: [] } });
    if (path === endpoint(primary)) return route.fulfill({ json: { ...latestAfter, messages } });
    return route.fulfill({ status: 404 });
  });
  await page.goto(panePath(primary));
  const region = page.getByRole("region", { name: "Messages" });
  await expect(region).toContainText("Message 29");
  await expect(page.locator("#root")).not.toHaveClass(/landing/);

  const state = () =>
    region.evaluate((area) => {
      const main = document.getElementById("main-content")!;
      return {
        top: area.scrollTop,
        overflow: area.scrollHeight - area.clientHeight,
        mainOverflow: main.scrollHeight - main.clientHeight,
        mainTop: main.scrollTop,
        page: window.scrollY,
      };
    });
  const start = await state();
  // The messages scroll inside their own region; the page area and the document stay still.
  expect(start.overflow).toBeGreaterThan(500);
  expect(start.mainOverflow).toBeLessThanOrEqual(0);
  expect(start.top).toBeGreaterThan(0);

  // Playwright cannot send touch or wheel scrolls to mobile WebKit: there the layout facts above
  // (the region overflows, nothing else does) are the check.
  if (browserName !== "chromium") return;
  const box = (await region.boundingBox())!;
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  const cdp = await page.context().newCDPSession(page);
  // A finger moving by `distance` pixels in 10 px steps; positive is down.
  async function swipe(distance: number, beforeRelease?: () => Promise<void>) {
    const step = Math.sign(distance) * 10;
    let at = y - distance / 2;
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y: at }] });
    for (let moved = 0; moved < Math.abs(distance); moved += 10) {
      at += step;
      await cdp.send("Input.dispatchTouchEvent", {
        type: "touchMove",
        touchPoints: [{ x, y: at }],
      });
      await page.evaluate(() => {
        const frame = Promise.withResolvers<void>();
        requestAnimationFrame(() => frame.resolve());
        return frame.promise;
      });
    }
    await beforeRelease?.();
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  }

  // Finger down reads older messages: the list moves up in scroll offset.
  await swipe(300);
  await expect.poll(async () => (await state()).top).toBeLessThan(start.top - 150);
  const middle = await state();
  expect(middle.top).toBeGreaterThan(100);
  await swipe(150);
  await expect.poll(async () => (await state()).top).toBeLessThan(middle.top - 100);
  // Finger up scrolls back toward the latest messages.
  const older = await state();
  await swipe(-200);
  await expect.poll(async () => (await state()).top).toBeGreaterThan(older.top + 100);
  const end = await state();
  expect(end.mainTop).toBe(0);
  expect(end.page).toBe(0);

  // Dragging down in the middle of the list is reading, not pull-to-refresh.
  const before = health;
  await expect(page.getByText(/to refresh$/)).toHaveCount(0);
  await swipe(150, () => expect(page.getByText(/to refresh$/)).toHaveCount(0));
  await expect.poll(async () => (await state()).top).toBeLessThan(end.top - 100);
  expect(health).toBe(before);
});

test("agent visits persist and reorder a flat list without stale panes", async ({ page }) => {
  const zonal = { ...primaryAgent, pane_id: "wA:p3", name: "Zonal agent" };
  const archive = { ...secondaryAgent, pane_id: "wB:p4", name: "Archive agent" };
  const obsolete = { ...primaryAgent, pane_id: "wA:p5", name: "Obsolete agent" };
  let available = [primaryAgent, zonal, obsolete, secondaryAgent, archive];
  await seedKey(page);
  await page.route(api, async (route) => {
    if (await rejectInvalidKey(route)) return;
    const path = decodeURIComponent(new URL(route.request().url()).pathname);
    if (path === "/api/agents") return route.fulfill({ json: { agents: available } });
    if (path === "/api/agents/password-prompts") return route.fulfill({ json: { prompts: [] } });
    const agent = available.find(({ pane_id }) => path === endpoint(pane_id));
    return agent ? route.fulfill({ json: emptyPage(agent) }) : route.fulfill({ status: 404 });
  });

  const link = ({ name }: Agent) => page.getByRole("link", { name: new RegExp(name) });
  const list = page.getByRole("list").filter({ has: link(primaryAgent) });
  const expectOrder = (ordered: Agent[]) =>
    expect(list.getByRole("link")).toHaveText(ordered.map(({ name }) => new RegExp(name)));
  const readRecent = () => page.evaluate((key) => localStorage.getItem(key), recentStorage);
  const back = page.getByRole("link", { name: "Back to Agents", exact: true });

  await page.goto("/agents");
  await expectOrder(available);
  await link(obsolete).click();
  await expect.poll(readRecent).toContain(obsolete.pane_id);
  await back.click();
  await link(primaryAgent).click();
  await expect.poll(readRecent).toContain(primary);
  await back.click();
  await link(secondaryAgent).click();
  await expect.poll(readRecent).toContain(secondary);

  available = available.filter((agent) => agent !== obsolete);
  await back.click();
  const reordered = [secondaryAgent, primaryAgent, zonal, archive];
  await expectOrder(reordered);
  for (const agent of reordered) await expect(link(agent)).toContainText(agent.workspace);
  await expect.poll(readRecent).not.toContain(obsolete.pane_id);

  await page.reload();
  await expectOrder(reordered);
});

test("password banners clear the field and report prompt gone", async ({ page }) => {
  const shell = "wB:p3";
  const base: PasswordPrompt = {
    pane_id: shell,
    workspace_id: "wB",
    workspace: "Review workspace",
    tab_id: "wB:t2",
    tab: "Terminal tab",
    name: "Build shell",
    prompt: "[sudo] password for test:",
    fingerprint: "a".repeat(64),
  };
  let prompts = [
    base,
    { ...base, pane_id: "wB:p4", name: "Deploy shell", fingerprint: "d".repeat(64) },
  ];
  const attempts: unknown[] = [];
  await seedKey(page);
  await page.route(api, async (route) => {
    if (await rejectInvalidKey(route)) return;
    const req = route.request();
    const path = decodeURIComponent(new URL(req.url()).pathname);
    if (path === "/api/agents") return route.fulfill({ json: { agents } });
    if (path === "/api/agents/password-prompts") return route.fulfill({ json: { prompts } });
    if (
      path === `/api/agents/panes/${shell}/password` ||
      path === "/api/agents/panes/wB:p4/password"
    ) {
      expect(req.headers()["x-pocket-intent"]).toBe("send-password");
      expect(req.headers()["content-type"]).toContain("application/json");
      attempts.push(req.postDataJSON());
      if (attempts.length === 1)
        return route.fulfill({ status: 502, json: { error: "Unavailable" } });
      if (attempts.length === 2) {
        prompts = prompts.filter((item) => item.pane_id !== shell);
        return route.fulfill({
          status: 409,
          json: { code: "password_prompt_changed", error: "Prompt changed" },
        });
      }
      prompts = [];
      return route.fulfill({ status: 204 });
    }
    return route.fulfill({ status: 404 });
  });

  await page.goto("/agents");
  const first = page
    .getByRole("region", { name: "Password requested" })
    .filter({ hasText: "Build shell" });
  await first.getByRole("button", { name: "Enter password" }).click();
  const password = first.getByLabel("Password", { exact: true });
  await expect(password).toHaveAttribute("type", "password");
  await expect(password).toHaveAttribute("autocomplete", "off");
  await password.fill("failed-fixture");
  await first.getByRole("button", { name: "Send password" }).click();
  await expect(first.getByRole("alert")).toContainText("Could not confirm password submission");
  await expect(password).toHaveValue("");
  await password.fill("expired-fixture");
  await first.getByRole("button", { name: "Send password" }).click();
  await expect(page.getByText("Prompt gone.", { exact: true })).toBeVisible();
  await expect(first).toHaveCount(0);

  const second = page
    .getByRole("region", { name: "Password requested" })
    .filter({ hasText: "Deploy shell" });
  await second.getByRole("button", { name: "Enter password" }).click();
  await second.getByLabel("Password", { exact: true }).fill("success-fixture");
  await second.getByRole("button", { name: "Send password" }).click();
  await expect(page.getByText("Password sent.", { exact: true })).toBeVisible();
  await expect(page.locator('input[type="password"]')).toHaveCount(0);
  expect(attempts).toEqual([
    { secret: "failed-fixture", fingerprint: base.fingerprint },
    { secret: "expired-fixture", fingerprint: base.fingerprint },
    { secret: "success-fixture", fingerprint: "d".repeat(64) },
  ]);
});

test("phone conversation shows agent identity and updates its working indicator while visible", async ({
  page,
}) => {
  let polls = 0;
  let current = latestAfter;
  await seedKey(page);
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.clock.install();
  await page.route(api, async (route) => {
    if (await rejectInvalidKey(route)) return;
    if (decodeURIComponent(new URL(route.request().url()).pathname) !== endpoint(primary))
      return route.fulfill({ status: 404 });
    polls++;
    return route.fulfill({ json: current });
  });
  await page.goto(panePath(primary));
  await expect(page.getByText("New session loaded.")).toBeVisible();
  const workspace = page.getByText(primaryAgent.workspace, { exact: true });
  const name = page.getByRole("heading", { name: primaryAgent.name, exact: true });
  const back = page.getByRole("link", { name: "Back to Agents", exact: true });
  const thread = page.getByRole("region", { name: "Messages", exact: true });
  const working = thread.getByRole("status", { name: "Agent is working", exact: true });
  const composer = page.locator("form").filter({
    has: page.getByRole("textbox", { name: "Message", exact: true }),
  });
  await expect(workspace).toBeVisible();
  await expect(name).toBeVisible();
  await expect(back).toBeVisible();
  const nameBox = (await name.boundingBox())!;
  const backBox = (await back.boundingBox())!;
  expect(backBox.x).toBeGreaterThan(nameBox.x);
  expect(backBox.y).toBeLessThan(nameBox.y + nameBox.height);
  await expect(page.getByText("Conversation", { exact: true })).toHaveCount(0);
  await expect(page.getByText(primary)).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Refresh", exact: true })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Forget key", exact: true })).toHaveCount(0);
  await expect(working).toBeVisible();
  expect((await thread.boundingBox())?.height).toBeGreaterThan(
    (await composer.boundingBox())!.height,
  );
  const workingAnimations = () =>
    working.evaluate((indicator) => indicator.getAnimations({ subtree: true }).length);
  await expect.poll(workingAnimations).toBeGreaterThan(0);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect.poll(workingAnimations).toBe(0);
  const initial = polls;
  await page.clock.runFor(3_050);
  await expect.poll(() => polls).toBe(initial + 1);
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await page.clock.runFor(9_100);
  expect(polls).toBe(initial + 1);
  current = { ...latestAfter, status: "idle" };
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect.poll(() => polls).toBe(initial + 2);
  await expect(working).toHaveCount(0);

  current = latestAfter;
  await page.evaluate(() => {
    function swipe(type: string, touches: Touch[]) {
      window.dispatchEvent(new TouchEvent(type, { touches }));
    }
    function at(clientY: number) {
      return new Touch({ identifier: 1, target: document.body, clientX: 20, clientY });
    }
    swipe("touchstart", [at(40)]);
    swipe("touchmove", [at(140)]);
    swipe("touchend", []);
  });
  await expect.poll(() => polls).toBe(initial + 3);
  await expect(working).toBeVisible();
});

test("Agents key unlocks a deep link, is cleared on 401, and can be forgotten @webkit", async ({
  page,
}, testInfo) => {
  let currentKey = testKey;
  let requests = 0;
  let rejected = 0;
  const leakedPaths: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (!api.test(pathname) && request.headers()["authorization"]) leakedPaths.push(pathname);
  });
  await page.route(api, async (route) => {
    requests++;
    if (await rejectInvalidKey(route, currentKey)) {
      rejected++;
      return;
    }
    switch (decodeURIComponent(new URL(route.request().url()).pathname)) {
      case endpoint(primary):
        return route.fulfill({ json: latestAfter });
      case "/api/agents":
        return route.fulfill({ json: { agents } });
      case "/api/agents/password-prompts":
        return route.fulfill({ json: { prompts: [] } });
      default:
        return route.fulfill({ status: 404 });
    }
  });

  await page.goto(panePath(primary));
  const field = page.getByLabel("Agents key", { exact: true });
  const unlock = page.getByRole("button", { name: "Unlock Agents", exact: true });
  await expect(field).toHaveAttribute("type", "password");
  await expect(field).toHaveAttribute("autocomplete", "off");
  expect(requests).toBe(0);
  await page.screenshot({ path: testInfo.outputPath("agents-key.png") });
  await field.fill("key with spaces");
  await unlock.click();
  await expect(page.getByRole("alert")).toContainText("without spaces or line breaks");
  expect(requests).toBe(0);
  await field.fill(testKey);
  await unlock.click();
  await expect(page.getByText("New session loaded.")).toBeVisible();
  expect(await page.evaluate((name) => localStorage.getItem(name), keyStorage)).toBe(testKey);
  const health = page.waitForRequest(
    (request) => new URL(request.url()).pathname === "/api/health",
  );
  await page.reload();
  await expect(page.getByText("New session loaded.")).toBeVisible();
  expect(await (await health).headerValue("authorization")).toBeNull();

  currentKey = `${"c".repeat(51)}a`;
  await expect(field).toBeVisible();
  await expect(field).toHaveValue("");
  await expect(page.getByText("New session loaded.")).toHaveCount(0);
  await expect.poll(() => rejected).toBeGreaterThan(0);
  expect(await page.evaluate((name) => localStorage.getItem(name), keyStorage)).toBeNull();

  await field.fill(currentKey);
  await unlock.click();
  await expect(page.getByText("New session loaded.")).toBeVisible();
  await page.getByRole("link", { name: "Back to Agents" }).click();
  const agent = page.getByRole("link", { name: /Core agent/ });
  await expect(agent).toBeVisible();
  await page.getByRole("button", { name: "Forget key", exact: true }).click();
  await expect(field).toHaveValue("");
  await expect(agent).toHaveCount(0);
  expect(await page.evaluate((name) => localStorage.getItem(name), keyStorage)).toBeNull();
  expect(leakedPaths).toEqual([]);
});
