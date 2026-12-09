import { defineConfig, devices } from "@playwright/test";

import { runDir } from "./specs/stack.ts";

export default defineConfig({
  testDir: "specs",
  outputDir: `${runDir}/results`,
  reporter: "list",
  use: { trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
