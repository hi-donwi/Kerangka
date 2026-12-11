import { defineConfig } from "@playwright/test";
import release from "./release.json" with { type: "json" };

export default defineConfig({
  testDir: "./e2e",
  workers: 1,
  reporter: "line",
  use: {
    baseURL: "http://127.0.0.1:4174",
    browserName: "chromium",
    headless: true,
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: {
    command: "npm run build && npm run preview -- --host 127.0.0.1 --port 4174",
    url: "http://127.0.0.1:4174" + release.basePath + "/",
    reuseExistingServer: false,
    timeout: 120000,
  },
});
