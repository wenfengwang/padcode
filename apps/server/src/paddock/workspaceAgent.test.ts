import { deriveAgentId, setPaddockApiForTesting } from "@t3tools/provider-paddock/sandbox";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { FakePaddockError } from "./testing/FakePaddock.ts";
import {
  agentIdSeed,
  makeSandboxWorkspaceRoots,
  sandboxPathOf,
  workspaceAgentIds,
} from "./workspaceAgent.ts";

const NAME = "padcode:workspace#padcode-template";

describe("agentIdSeed", () => {
  it("keys the id by the project and its secret", () => {
    const key = new Uint8Array(32).fill(1);
    const seed = agentIdSeed(NAME, { id: "prj_a", key });
    expect(seed).toBe("project:9945d4eb712a36b97f9288ca08c573f7f9aa9c5edbfcb45766634e59b748f3c2");
    expect(agentIdSeed(NAME, { id: "prj_a", key })).toBe(seed);
    expect(agentIdSeed(NAME, { id: "prj_b", key })).not.toBe(seed);
    expect(agentIdSeed(NAME, { id: "prj_a", key: new Uint8Array(32).fill(2) })).not.toBe(seed);
    expect(seed).not.toContain(NAME);
  });
});

describe("workspaceAgentIds", () => {
  it("keeps the seed's own id first and gives each later generation a new one", () => {
    const ids = workspaceAgentIds("project:abc");
    expect(ids(0)).toBe(deriveAgentId("project:abc"));
    expect(new Set([ids(0), ids(1), ids(2)]).size).toBe(3);
    expect(workspaceAgentIds("project:abc")(1)).toBe(ids(1));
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
      const roots = makeSandboxWorkspaceRoots(() => AGENT);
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
      const roots = makeSandboxWorkspaceRoots(() => AGENT);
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

  it.effect("moves to the next generation's agent when the agent was deleted", () =>
    Effect.gen(function* () {
      const ids = workspaceAgentIds("project:deleted");
      const deleted = ids(0);
      const agents = new Set<string>();
      const calls: Array<string> = [];
      setPaddockApiForTesting({
        agents: {
          get: async (id: string) => {
            calls.push(`get ${id}`);
            if (!agents.has(id)) throw new FakePaddockError(404, "not_found", "no agent");
            return { id };
          },
          create: async (request: { id: string }) => {
            calls.push(`create ${request.id}`);
            if (request.id === deleted)
              throw new FakePaddockError(409, "conflict", "the agent id is used already", {
                reason: "agent_id_exists",
              });
            agents.add(request.id);
            return { id: request.id };
          },
        },
        templates: {
          listVersions: () => [],
          createVersion: async () => ({ version: { version: 1 } }),
        },
        sandbox: {
          exec: async (id: string) => {
            calls.push(`exec ${id}`);
            return { exitCode: 0, stdout: "", stderr: "" };
          },
        },
      } as never);
      const roots = makeSandboxWorkspaceRoots(ids);
      expect(yield* roots.toStoredRoot("demo")).toBe(
        `/sandboxes/${ids(1)}/home/user/workspace/demo`,
      );
      expect(yield* roots.toStoredRoot("other")).toBe(
        `/sandboxes/${ids(1)}/home/user/workspace/other`,
      );
      expect(calls).toEqual([
        `get ${deleted}`,
        `create ${deleted}`,
        `get ${deleted}`,
        `get ${ids(1)}`,
        `create ${ids(1)}`,
        `exec ${ids(1)}`,
      ]);
      expect(roots.toUserPath(`/sandboxes/${ids(1)}/home/user/workspace/demo`)).toBe(
        "/home/user/workspace/demo",
      );
      expect(roots.toUserPath(`/sandboxes/${deleted}/home/user/workspace/demo`)).toBe(
        `/sandboxes/${deleted}/home/user/workspace/demo`,
      );
    }).pipe(Effect.ensuring(Effect.sync(() => setPaddockApiForTesting(undefined)))),
  );

  it.effect("keeps its id on another conflict", () =>
    Effect.gen(function* () {
      const creates: Array<string> = [];
      setPaddockApiForTesting({
        agents: {
          get: async () => {
            throw new FakePaddockError(404, "not_found", "no agent");
          },
          create: async (request: { id: string }) => {
            creates.push(request.id);
            throw new FakePaddockError(409, "conflict", "a create with this key is running");
          },
        },
        templates: {
          listVersions: () => [],
          createVersion: async () => ({ version: { version: 1 } }),
        },
      } as never);
      const ids = workspaceAgentIds("project:conflict");
      const error = yield* Effect.flip(makeSandboxWorkspaceRoots(ids).toStoredRoot("demo"));
      expect(error.message).toBe(
        "Padcode could not create your Paddock agent: a create with this key is running.",
      );
      expect(creates).toEqual([ids(0)]);
    }).pipe(Effect.ensuring(Effect.sync(() => setPaddockApiForTesting(undefined)))),
  );

  it.effect("reports a failure to read the agent as the add's error", () =>
    Effect.gen(function* () {
      setPaddockApiForTesting({
        agents: {
          get: async () => {
            throw new FakePaddockError(503, "unavailable", "Paddock is down");
          },
        },
      } as never);
      const roots = makeSandboxWorkspaceRoots(workspaceAgentIds("project:down"));
      const error = yield* Effect.flip(roots.toStoredRoot("demo"));
      expect(error.message).toBe("Padcode could not read your Paddock agent: Paddock is down.");
    }).pipe(Effect.ensuring(Effect.sync(() => setPaddockApiForTesting(undefined)))),
  );

  it.effect("tells a path in a deleted agent's sandbox from one in a live sandbox", () =>
    Effect.gen(function* () {
      const DELETED = "agt_01kdvdna00fpmanbyede8e50ar";
      const DOWN = "agt_01kdvdna00down000000000000";
      setPaddockApiForTesting({
        agents: {
          get: async (id: string) => {
            if (id === DELETED) throw new FakePaddockError(404, "not_found", "no agent");
            if (id === DOWN) throw new FakePaddockError(503, "unavailable", "Paddock is down");
            return { id };
          },
        },
      } as never);
      const roots = makeSandboxWorkspaceRoots(() => AGENT);
      expect(yield* roots.isInDeletedSandbox(`/sandboxes/${DELETED}/home/user/workspace/x`)).toBe(
        true,
      );
      expect(yield* roots.isInDeletedSandbox(`/sandboxes/${AGENT}/home/user/workspace/x`)).toBe(
        false,
      );
      expect(yield* roots.isInDeletedSandbox(`/sandboxes/${DOWN}/home/user/workspace/x`)).toBe(
        false,
      );
      expect(yield* roots.isInDeletedSandbox("/home/user/workspace/x")).toBe(false);
    }).pipe(Effect.ensuring(Effect.sync(() => setPaddockApiForTesting(undefined)))),
  );
});
