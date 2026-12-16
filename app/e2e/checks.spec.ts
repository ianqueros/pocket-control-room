import { execFileSync } from "node:child_process";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";
import { pullToRefresh } from "./pull-refresh";

const cwd = fileURLToPath(new URL("../../", import.meta.url));
const probeState = process.env.POCKET_E2E_PROBE_STATE;
if (!probeState) throw new Error("Run Compose browser tests with bash app/e2e/run.sh");
const failureMarker = join(probeState, "fail");

function worker(action: "start" | "stop") {
  const args = action === "stop" ? ["stop", "-t", "2"] : ["start"];
  execFileSync("docker", ["compose", ...args, "worker"], { cwd, stdio: "pipe", timeout: 8_000 });
}

test("board refreshes through failure, recovery, and staleness and keeps evidence", async ({
  page,
}) => {
  await page.clock.install();
  await page.goto("/");
  const board = page.getByRole("region", { name: "Checks", exact: true });
  const group = board.getByRole("region", { name: "Test targets" });
  const incidents = page.getByRole("region", { name: "Open incidents" });
  const check = group.getByRole("link", { name: /Local readiness/ });
  const row = check.locator("xpath=ancestor::li[1]");
  const overall = page.getByRole("region", { name: "Overall status" }).getByRole("status");
  const groupButton = group.getByRole("button");

  async function seeStatus(status: string) {
    await expect(async () => {
      await page.clock.fastForward("00:30");
      await expect(groupButton.getByText(status, { exact: true })).toBeVisible({ timeout: 600 });
    }).toPass({ intervals: [300], timeout: 10_000 });
    await expect(overall).toHaveText(status);
    if ((await groupButton.getAttribute("aria-expanded")) === "false") await groupButton.click();
    await expect(row.getByText(status, { exact: true })).toBeVisible();
  }

  await seeStatus("OK");
  const pocket = board.getByRole("region", { name: "Pocket" });
  await pocket.getByRole("button").click();
  await pocket.getByRole("link", { name: /Worker/ }).click();
  await expect(page.getByText("Silence threshold")).toBeVisible();
  await expect(page.getByText("300 s", { exact: true })).toBeVisible();
  await page.getByRole("link", { name: "Back to control room" }).click();
  try {
    writeFileSync(failureMarker, "503\n");
    await seeStatus("Failed");
    const open = incidents.getByRole("link", { name: "Local readiness" });
    await expect(open).toBeVisible();
    await expect(
      open.locator("xpath=ancestor::li[1]").getByText("Failed", { exact: true }),
    ).toBeVisible();
    await check.click();
    await expect(page).toHaveURL(/\/checks\/local-readiness$/);
    await page.reload();
    await expect(page.getByRole("heading", { name: "Local readiness" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Definition" })).toBeVisible();
    await expect(page.getByText("http://probe:8080/", { exact: true })).toBeVisible();
    await expect(page.getByRole("heading", { name: "History", exact: true })).toBeVisible();
    const incidentHistory = page.getByRole("region", { name: "Incident history" });
    await expect(incidentHistory.getByText("Open", { exact: true })).toBeVisible();
    const failedRun = page
      .getByRole("region", { name: "History", exact: true })
      .getByRole("listitem")
      .filter({ hasText: /HTTP 503/ })
      .first();
    await failedRun.getByText("Evidence", { exact: true }).click();
    await expect(failedRun.getByText(/"status_code": 503/)).toBeVisible();
  } finally {
    rmSync(failureMarker, { force: true });
  }
  await page.getByRole("link", { name: "Back to control room" }).click();
  await seeStatus("OK");
  await expect(incidents.getByText("No open incidents.")).toBeVisible();
  await check.click();
  const recovered = page
    .getByRole("region", { name: "Incident history" })
    .getByRole("listitem")
    .filter({ hasText: "Unexpected HTTP 503" });
  await expect(recovered.getByText("Recovered", { exact: true })).toBeVisible();

  // A stopped worker cannot confirm that a single target has missed its runs.
  await page.getByRole("link", { name: "Back to control room" }).click();
  worker("stop");
  try {
    await seeStatus("Stale");
    await expect(incidents.getByText("No open incidents.")).toBeVisible();
  } finally {
    worker("start");
  }
  await seeStatus("OK");
});

test("the gateway does not expose worker routes or owner API responses anonymously", async ({
  request,
  baseURL,
}) => {
  for (const path of [
    "/api/checks",
    "/api/checks/local-readiness",
    "/checks/local-readiness",
    "/api/alerts",
  ]) {
    expect((await fetch(new URL(path, baseURL))).status).toBe(403);
  }
  expect((await request.post("/api/alerts/test")).status()).toBe(403);
  expect(
    (
      await fetch(new URL("/api/alerts/test", baseURL), {
        method: "POST",
        headers: { "X-Pocket-Intent": "test-alert" },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await request.get("/internal/worker/checks", {
        headers: { Authorization: `Bearer ${process.env.POCKET_WORKER_TOKEN}` },
      })
    ).status(),
  ).toBe(404);
  expect((await request.post("/internal/worker/checks/local-readiness/results")).status()).toBe(
    405,
  );
});

test("the report gateway uses only reporter auth and the board keeps the last successful run", async ({
  page,
  request,
  baseURL,
}) => {
  const homelabToken = process.env.POCKET_E2E_HOMELAB_REPORT_TOKEN;
  const workstationToken = process.env.POCKET_E2E_WORKSTATION_REPORT_TOKEN;
  const workerToken = process.env.POCKET_WORKER_TOKEN;
  const successAt = process.env.POCKET_E2E_REPORT_SUCCESS_AT;
  if (!homelabToken || !workstationToken || !workerToken || !successAt)
    throw new Error("Report credentials must be prepared by app/e2e/run.sh");
  const path = "/api/reports/local-backup";
  const end = Date.now();
  const report = {
    status: "fail",
    started_at: new Date(end - 30_000).toISOString(),
    ended_at: new Date(end).toISOString(),
    summary: "Archive write failed",
    evidence: { destination: "backup disk" },
  };

  function post(token?: string, target = path, body = report) {
    return fetch(new URL(target, baseURL), {
      method: "POST",
      headers: token
        ? { "Content-Type": "application/json", Authorization: `Bearer ${token}` }
        : { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }

  expect((await request.post(path, { data: report })).status()).toBe(401);
  expect((await post(workerToken)).status).toBe(401);
  expect((await post(workstationToken)).status).toBe(403);
  expect((await post(homelabToken, "/api/reports/local-readiness")).status).toBe(404);
  expect((await fetch(new URL(path, baseURL))).status).toBe(403);
  expect((await post(homelabToken, `${path}/`)).status).toBe(403);
  expect((await post(homelabToken, "/api/alerts/test")).status).toBe(403);

  // Fetch normalizes dot segments and combines duplicate request headers.
  function rawPost(target: string, authorization: string | string[]) {
    const { promise, resolve, reject } = Promise.withResolvers<number | undefined>();
    const request = httpRequest(
      new URL("/", baseURL),
      {
        method: "POST",
        path: target,
        headers: { Authorization: authorization, "Content-Type": "application/json" },
      },
      (response) => {
        response.resume();
        resolve(response.statusCode);
      },
    );
    request.on("error", reject);
    request.end(JSON.stringify(report));
    return promise;
  }
  expect(await rawPost("/api/reports/alias/../local-backup", `Bearer ${homelabToken}`)).toBe(403);
  expect(await rawPost(path, [`Bearer ${homelabToken}`, `Bearer ${workerToken}`])).toBe(401);

  await page.goto("/");
  const group = page.getByRole("region", { name: "Backups" });
  const check = group.getByRole("link", { name: "Local backup" });
  const row = check.locator("xpath=ancestor::li[1]");
  const lastSuccess = row.getByText("Last success:", { exact: false });
  await group.getByRole("button").click();
  await expect(row.getByText("Fixture backup completed", { exact: true })).toBeVisible();
  await expect(lastSuccess).toContainText("ago");
  await expect(lastSuccess.locator("time")).toHaveAttribute("datetime", successAt);
  await expect(row.getByText("Last error: None", { exact: true })).toBeVisible();

  expect((await post(homelabToken)).status).toBe(204);
  try {
    await page.reload();
    await expect(row.getByText("Failed", { exact: true })).toBeVisible();
    await expect(row.getByText("Archive write failed", { exact: true })).toBeVisible();
    await expect(row.getByText("Last error: Archive write failed", { exact: true })).toBeVisible();
    await expect(lastSuccess.locator("time")).toHaveAttribute("datetime", successAt);
    await expect(row.getByText("Last report:", { exact: false }).locator("time")).toHaveAttribute(
      "datetime",
      report.ended_at,
    );

    await page.setViewportSize({ width: 390, height: 844 });
    await page.emulateMedia({ colorScheme: "dark" });
    await check.click();
    await expect(page.getByText("daily 00:00 America/Sao_Paulo", { exact: true })).toBeVisible();
    const recent = page.getByRole("list", { name: "Recent reports, newest first" });
    await expect(recent.getByRole("listitem").first()).toHaveText("Failed");
    await expect(recent.getByRole("listitem").nth(1)).toHaveText("OK");
    await page.screenshot({
      path: fileURLToPath(new URL("./screenshots/phone-check-detail.png", import.meta.url)),
      animations: "disabled",
      scale: "css",
    });
    const history = page.getByRole("region", { name: "Report history" });
    const failure = history.getByRole("listitem").filter({ hasText: report.summary });
    await expect(failure.getByText("Failed", { exact: true })).toBeVisible();
    await expect(failure.getByText("Started:", { exact: false }).locator("time")).toHaveAttribute(
      "datetime",
      report.started_at,
    );
    await expect(failure.getByText("Ended:", { exact: false }).locator("time")).toHaveAttribute(
      "datetime",
      report.ended_at,
    );
    await expect(failure.getByText(/"destination": "backup disk"/)).toBeHidden();
    await failure.getByText("Evidence", { exact: true }).click();
    await expect(failure.getByText(/"destination": "backup disk"/)).toBeVisible();
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await failure.getByRole("button", { name: "Copy JSON" }).click();
    await expect(failure.getByText("JSON copied.", { exact: true })).toBeVisible();
    expect(JSON.parse(await page.evaluate(() => navigator.clipboard.readText()))).toEqual(
      report.evidence,
    );
    await expect(history.getByText("Fixture backup completed", { exact: true })).toBeVisible();
  } finally {
    expect(
      (
        await post(homelabToken, path, {
          ...report,
          status: "ok",
          ended_at: new Date().toISOString(),
          summary: "Fixture backup recovered",
          evidence: { destination: "backup disk" },
        })
      ).status,
    ).toBe(204);
  }
});

test("owner can test both notification channels on the board", async ({ page }) => {
  await page.goto("/");
  const channels = page.getByRole("region", { name: "Alert channels" });
  await channels.getByRole("button", { name: "Send test alert" }).click();
  const results = channels.getByRole("list", { name: "Test alert results" });
  await expect(results.getByText("Telegram: Sent")).toBeVisible();
  await expect(results.getByText("Email: Sent")).toBeVisible();
});

test("owner reviews a changed SSH key and accepts the exact baseline", async ({
  page,
  request,
}) => {
  const fixture = readFileSync(new URL("./collector-report.py", import.meta.url));
  function collectorRun(mode: "new" | "confirm") {
    execFileSync("docker", ["compose", "exec", "-T", "server", "python", "-", mode], {
      cwd,
      input: fixture,
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 8_000,
    });
  }
  collectorRun("new");
  await page.goto("/");
  await page
    .getByRole("region", { name: "vps" })
    .getByRole("link", { name: "Login users and authorized keys" })
    .click();
  const candidate = page.getByRole("region", { name: "Baseline candidate" });
  await expect(candidate.getByText("operator:")).toBeVisible();
  await expect(candidate.getByText("SHA256:fixture-new")).toBeVisible();
  expect(
    (await request.post(`/api/checks/local-users/baseline?revision=${"0".repeat(64)}`)).status(),
  ).toBe(403);
  await candidate.getByRole("button", { name: "Accept baseline" }).click();
  await expect(candidate.getByText("Baseline accepted.")).toBeVisible();
  await expect(candidate.getByRole("button", { name: "Accept baseline" })).toHaveCount(0);
  const history = page.getByRole("region", { name: "Incident history" });
  await expect(history.getByText("Open", { exact: true })).toBeVisible();
  collectorRun("confirm");
  await pullToRefresh(page);
  await expect(history.getByText("Recovered", { exact: true })).toBeVisible();
});
