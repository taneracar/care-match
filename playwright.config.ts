import { defineConfig, devices } from "@playwright/test";

const API_PORT = 4310;
const WEB_PORT = 5180;

export default defineConfig({
  testDir: "e2e",
  timeout: 30_000,
  fullyParallel: false,
  workers: 1,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["html", { open: "never" }]] : "list",
  use: { baseURL: `http://localhost:${WEB_PORT}`, trace: "retain-on-failure" },
  projects: [
    { name: "desktop", use: { ...devices["Desktop Chrome"] } },
    { name: "phone", use: { ...devices["Pixel 7"] } },
  ],
  webServer: {
    // A fresh in-memory database and a pinned clock (Mon 7 Dec 2026, 09:00 PST) per run.
    command: `node scripts/dev.mjs`,
    env: { API_PORT: String(API_PORT), FAKE_NOW: "2026-12-07T17:00:00Z" },
    url: `http://localhost:${WEB_PORT}`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
