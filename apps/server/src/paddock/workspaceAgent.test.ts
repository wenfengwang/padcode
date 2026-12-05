import { setPaddockApiForTesting } from "@t3tools/provider-paddock/sandbox";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { agentIdSeed, makeSandboxWorkspaceRoots, sandboxPathOf } from "./workspaceAgent.ts";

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

describe("makeSandboxWorkspaceRoots", () => {
  const AGENT = "agt_01kdvdna00ez2s2shpna0s9f55";

  it.effect("keeps a sandbox path in its sandbox, `..` included", () =>
    Effect.gen(function* () {
      const roots = makeSandboxWorkspaceRoots(AGENT);
      expect(yield* roots.toStoredRoot(` /sandboxes/${AGENT}/../../etc `)).toBe(
        `/sandboxes/${AGENT}/etc`,
      );
      expect(yield* roots.toStoredRoot(`/sandboxes/${AGENT}/home/user/x/`)).toBe(
        `/sandboxes/${AGENT}/home/user/x/`,
      );
    }),
  );

  it.effect("adds and browses typed paths in the user's sandbox, readying it once", () =>
    Effect.gen(function* () {
      const calls: Array<string> = [];
      setPaddockApiForTesting({
        agents: {
          get: async (id: string) => {
            calls.push(`get ${id}`);
            return { id };
          },
        },
        sandbox: {
          exec: async (id: string) => {
            calls.push(`exec ${id}`);
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
      } as never);
      const roots = makeSandboxWorkspaceRoots(AGENT);
      expect(yield* roots.toStoredRoot(" demo ")).toBe(
        `/sandboxes/${AGENT}/home/user/workspace/demo`,
      );
      expect(yield* roots.toStoredRoot("~/src/app")).toBe(`/sandboxes/${AGENT}/home/user/src/app`);
      expect(yield* roots.toStoredRoot("/tmp/../srv")).toBe(`/sandboxes/${AGENT}/srv`);
      // An existing agent is adopted, and git is readied once per server process.
      expect(calls).toEqual([`get ${AGENT}`, `exec ${AGENT}`]);
      expect(roots.toUserPath(`/sandboxes/${AGENT}/home/user/workspace/demo`)).toBe(
        "/home/user/workspace/demo",
      );
      expect(roots.toUserPath("/sandboxes/agt_01other/x")).toBe("/sandboxes/agt_01other/x");
    }).pipe(Effect.ensuring(Effect.sync(() => setPaddockApiForTesting(undefined)))),
  );
});
