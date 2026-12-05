import { deriveAgentId } from "@t3tools/provider-paddock/sandbox";
import { describe, expect, it } from "@effect/vitest";

import { agentIdSeed } from "./bootstrap.ts";

const REPO = "https://github.com/octocat/Hello-World.git";

describe("agentIdSeed", () => {
  it("keeps the id a server without a project always had", () => {
    expect(agentIdSeed(REPO, undefined)).toBe(REPO);
    expect(deriveAgentId(agentIdSeed(`${REPO}#padcode-template`, undefined))).toBe(
      "agt_01kdvdna00ekkt28emsc6tg2da",
    );
  });

  it("keys a project's id by the data directory's secret", () => {
    const key = new Uint8Array(32).fill(1);
    const seed = agentIdSeed(REPO, { id: "prj_a", key });
    expect(agentIdSeed(REPO, { id: "prj_a", key })).toBe(seed);
    expect(agentIdSeed(REPO, { id: "prj_b", key })).not.toBe(seed);
    expect(agentIdSeed(REPO, { id: "prj_a", key: new Uint8Array(32).fill(2) })).not.toBe(seed);
    expect(seed).not.toContain(REPO);
  });
});
