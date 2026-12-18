// Captures the README screenshots from a running demo: node app/scripts/readme-screenshots.mjs <url>
// Run through `make screenshots`, which starts a fresh demo and waits for its incident.
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const base = process.argv[2];
if (!base) throw new Error("Usage: readme-screenshots.mjs <demo url>");
const out = (name) => fileURLToPath(new URL(`../../docs/screenshots/${name}.png`, import.meta.url));

const browser = await chromium.launch();
try {
  const context = await browser.newContext({
    baseURL: base,
    viewport: { width: 430, height: 932 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    colorScheme: "light",
  });
  // The demo Agents stand-in accepts any key.
  await context.addInitScript(() => localStorage.setItem("pocket-agents-key", "demo"));
  const page = await context.newPage();

  await page.goto("/");
  await page.getByRole("heading", { name: "Open incidents" }).waitFor();
  await page.getByText("fails on purpose").first().waitFor();
  await page.screenshot({ path: out("board") });

  await page.goto(`/agents/${encodeURIComponent("w1:p1")}`);
  await page.getByText("Server part done").waitFor();
  await page.screenshot({ path: out("agents") });

  await page.goto("/tasks/alert-policy");
  await page.getByRole("link", { name: "Brief", exact: true }).click();
  await page.getByText("84 incidents").waitFor();
  await page.screenshot({ path: out("task") });
} finally {
  await browser.close();
}
