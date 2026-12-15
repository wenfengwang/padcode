import { defineConfig, devices } from "@playwright/test";

import { runDir } from "./specs/stack.ts";

export default defineConfig({
  testDir: "specs",
  ...(process.env.E2E_LOGIN === "cloud"
    ? { testMatch: "login.spec.ts" }
    : process.env.E2E_FIRST_AGENT === "1"
      ? { testMatch: "first-agent.spec.ts" }
      : { testIgnore: ["login.spec.ts", "first-agent.spec.ts"] }),
  outputDir: `${runDir}/results`,
  reporter: "list",
  use: { trace: "retain-on-failure" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});
