import { fileURLToPath } from "node:url";
import { expect, test } from "@playwright/test";

const privateURL = process.env.POCKET_E2E_PRIVATE_URL;
const publicURL = process.env.POCKET_E2E_PUBLIC_URL;

// One CDP authenticator across both tabs' entry origins, without device prompts or production data.
test("a privately enrolled passkey opens public Pocket, refreshes, and signs out", async ({
  browser,
}) => {
  if (!privateURL || !publicURL)
    throw new Error("Use app/e2e/run.sh for the isolated TLS listeners");
  const context = await browser.newContext({
    ignoreHTTPSErrors: true,
    // Deliberately spoof the Serve identity on the public listener too.
    extraHTTPHeaders: { "Tailscale-User-Login": process.env.POCKET_OWNER_LOGIN! },
  });
  const remoteImage = "https://images.example.invalid/logo.svg";
  await context.route(remoteImage, (route) =>
    route.fulfill({
      path: fileURLToPath(new URL("../../demo/group-assets/example.svg", import.meta.url)),
      contentType: "image/svg+xml",
    }),
  );
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  try {
    await cdp.send("WebAuthn.enable");
    await cdp.send("WebAuthn.addVirtualAuthenticator", {
      options: {
        protocol: "ctap2",
        transport: "internal",
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    });

    await page.goto(`${privateURL}/access`);
    await page.getByRole("button", { name: "Add a passkey" }).click();
    await expect(page.getByText("Passkey added.", { exact: false })).toBeVisible();

    async function privateOnlyRoutesAreHidden() {
      for (const path of [
        "/api/auth/register/options",
        "/api/auth/register/verify",
        "/api/auth/password",
        "/api/reports/local-backup",
      ]) {
        const response = await context.request.post(`${publicURL}${path}`, {
          headers: { Origin: publicURL! },
          data: {},
        });
        expect(response.status(), path).toBe(404);
      }
    }

    await privateOnlyRoutesAreHidden();
    expect((await context.request.get(`${publicURL}/api/tasks`)).status()).toBe(401);
    for (const path of ["/api/group-images", "/api/group-images/example.svg"]) {
      expect((await context.request.get(`${publicURL}${path}`)).status(), path).toBe(401);
    }
    await page.goto(`${publicURL}/tasks`);
    await expect(page.getByRole("heading", { name: "Sign in to Pocket" })).toBeVisible();
    await expect(page.getByRole("navigation", { name: "Main" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Sign in with password" })).toHaveCount(0);
    await page.getByRole("button", { name: "Sign in with a passkey" }).click();
    await expect(page).toHaveURL(`${publicURL}/tasks`);
    await expect(page.getByRole("link", { name: "Alpha review" })).toBeVisible();
    await privateOnlyRoutesAreHidden();

    await page.getByRole("link", { name: "Agents" }).click();
    await expect(page.getByRole("button", { name: "Unlock Agents" })).toBeVisible();

    await context.clearCookies({ name: "__Host-pocket-public-access" });
    const second = await context.newPage();
    let refreshRequests = 0;
    context.on("request", (request) => {
      if (request.url() === `${publicURL}/api/auth/refresh`) refreshRequests++;
    });
    await Promise.all([page.goto(publicURL), second.goto(publicURL)]);
    await expect(page.getByRole("heading", { name: "Control room" })).toBeVisible();
    await expect(second.getByRole("heading", { name: "Control room" })).toBeVisible();
    expect(refreshRequests).toBe(1);
    for (const tab of [page, second]) {
      const image = tab.getByRole("region", { name: "Globex", exact: true }).locator("img");
      await expect(image).toHaveAttribute("src", remoteImage);
      await expect
        .poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth))
        .toBeGreaterThan(0);
    }
    expect(
      await page.evaluate(async () => (await navigator.serviceWorker.getRegistrations()).length),
    ).toBe(0);

    await page.getByRole("link", { name: "Access", exact: true }).click();
    await expect(page.getByRole("button", { name: "Add a passkey" })).toHaveCount(0);
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page.getByRole("heading", { name: "Sign in to Pocket" })).toBeVisible();
    expect((await context.request.get(`${publicURL}/api/tasks`)).status()).toBe(401);
    expect(await (await context.request.get(`${privateURL}/api/auth/session`)).json()).toEqual({
      authenticated: true,
      zone: "private",
    });
  } finally {
    await context.close();
  }
});
