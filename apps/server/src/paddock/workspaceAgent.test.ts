import { describe, expect, it } from "@effect/vitest";

import { agentIdSeed, sandboxPathOf } from "./workspaceAgent.ts";

const NAME = "padcode:workspace#padcode-template";

describe("agentIdSeed", () => {
  it("keys the id by the project and its secret", () => {
    const key = new Uint8Array(32).fill(1);
    const seed = agentIdSeed(NAME, { id: "prj_a", key });
    expect(agentIdSeed(NAME, { id: "prj_a", key })).toBe(seed);
    expect(agentIdSeed(NAME, { id: "prj_b", key })).not.toBe(seed);
    expect(agentIdSeed(NAME, { id: "prj_a", key: new Uint8Array(32).fill(2) })).not.toBe(seed);
    expect(seed).not.toContain(NAME);
  });
});

describe("sandboxPathOf", () => {
  it("reads the path the user typed as a path in the sandbox", () => {
    expect(sandboxPathOf("demo")).toBe("/home/user/workspace/demo");
    expect(sandboxPathOf(" demo/app/ ")).toBe("/home/user/workspace/demo/app/");
    expect(sandboxPathOf("~")).toBe("/home/user");
    expect(sandboxPathOf("~/src/x")).toBe("/home/user/src/x");
    expect(sandboxPathOf("/home/user/workspace/demo")).toBe("/home/user/workspace/demo");
    expect(sandboxPathOf("/tmp/../srv")).toBe("/srv");
    expect(sandboxPathOf("../x")).toBe("/home/user/x");
  });
});
