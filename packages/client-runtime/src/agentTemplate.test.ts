import { describe, expect, it } from "vite-plus/test";

import { canUpgradeAgent } from "./agentTemplate.ts";

describe("canUpgradeAgent", () => {
  it("offers upgrades only to older versions of the same template", () => {
    const next = { name: "padcode", version: 2 };
    const older = { template: { name: "padcode", version: 1 } };
    expect(canUpgradeAgent(older, next)).toBe(true);
    expect(canUpgradeAgent(older, null)).toBe(false);
    expect(canUpgradeAgent({ template: null }, next)).toBe(false);
    expect(canUpgradeAgent({ template: { name: "other", version: 1 } }, next)).toBe(false);
    expect(canUpgradeAgent({ template: next }, next)).toBe(false);
    expect(canUpgradeAgent({ template: { name: "padcode", version: 3 } }, next)).toBe(false);
  });
});
