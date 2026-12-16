import { defineConfig, devices } from "@playwright/test";

const baseURL = process.env.POCKET_E2E_URL;
const login = process.env.POCKET_OWNER_LOGIN;
if (!baseURL || !login) throw new Error("Run Compose browser tests with bash app/e2e/run.sh");

export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  use: { baseURL, extraHTTPHeaders: { "Tailscale-User-Login": login } },
  projects: [
    { name: "chromium", use: devices["Pixel 7"] },
    // Engine-specific behavior (iOS Safari uses WebKit): only tests tagged @webkit.
    { name: "webkit", use: devices["iPhone 13"], grep: /@webkit/ },
  ],
});
