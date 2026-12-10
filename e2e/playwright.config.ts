import { defineConfig, devices } from "@playwright/test";

import { runDir } from "./specs/stack.ts";

export default defineConfig({
  testDir: "specs",
  ...(process.env.E2E_LOGIN === "cloud"
    ? { testMatch: "login.spec.ts" }
    : { testIgnore: "login.spec.ts" }),
  outputDir: `${runDir}/results`,
  reporter: "list",
  use: { trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
