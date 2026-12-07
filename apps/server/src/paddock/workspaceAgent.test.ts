import { setPaddockApiForTesting } from "@t3tools/provider-paddock/sandbox";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { FakePaddockError } from "./testing/FakePaddock.ts";
import { makeSandboxWorkspaceRoots, sandboxPathOf } from "./workspaceAgent.ts";

const agentId = (n: number) => `agt_01kdvdna00ez2s2shpna0s9f${String(n).padStart(2, "0")}`;

interface FakeAgent {
  id: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

/** A Paddock project's agents in memory, with the calls made to them. */
function fakeProject(initial: ReadonlyArray<FakeAgent> = []) {
  const agents = new Map(initial.map((agent) => [agent.id, { ...agent }]));
  const calls: Array<string> = [];
  let minted = 50;
  const read = (id: string) => {
    const agent = agents.get(id);
    if (!agent) throw new FakePaddockError(404, "not_found", "no agent");
    return agent;
  };
  setPaddockApiForTesting({
    agents: {
      list: async function* () {
        calls.push("list");
        yield* agents.values();
      },
      get: async (id: string) => {
        calls.push(`get ${id}`);
        return read(id);
      },
      create: async (request: { metadata: Record<string, unknown> }) => {
        const id = agentId(minted++);
        calls.push(`create ${id} ${String(request.metadata.machineName)}`);
        const agent = { id, metadata: request.metadata, createdAt: `2026-12-07T00:${minted}:00Z` };
        agents.set(id, agent);
        return agent;
      },
      update: async (id: string, request: { metadata: Record<string, unknown> }) => {
        calls.push(`update ${id}`);
        const agent = read(id);
        agent.metadata = { ...agent.metadata, ...request.metadata };
        return agent;
      },
      delete: async (id: string) => {
        calls.push(`delete ${id}`);
        read(id);
        agents.delete(id);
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
  return { agents, calls };
}

const resetPaddock = Effect.ensuring(Effect.sync(() => setPaddockApiForTesting(undefined)));

/** The user's deterministic workspace agent and the owner's migrated agent, as they exist now. */
const FIRST: FakeAgent = {
  id: agentId(1),
  metadata: { app: "paddock-code", workspace: "default" },
  createdAt: "2026-12-01T00:00:00Z",
};
const MIGRATED: FakeAgent = {
  id: agentId(2),
  metadata: { app: "paddock-code", migratedFrom: "paddock-0.0" },
  createdAt: "2026-12-02T00:00:00Z",
};
const OTHER_APP: FakeAgent = {
  id: agentId(3),
  metadata: { app: "something-else" },
  createdAt: "2026-11-01T00:00:00Z",
};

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

describe("makeSandboxWorkspaceRoots paths", () => {
  it.effect("keeps a path on each machine in that machine's sandbox, `..` included", () =>
    Effect.gen(function* () {
      const { calls } = fakeProject([FIRST, MIGRATED]);
      const roots = makeSandboxWorkspaceRoots();
      for (const machine of [FIRST.id, MIGRATED.id]) {
        expect(yield* roots.toStoredRoot(` /sandboxes/${machine}/../../etc `)).toBe(
          `/sandboxes/${machine}/etc`,
        );
        expect(yield* roots.toStoredRoot(`/sandboxes/${machine}/home/user/workspace/app`)).toBe(
          `/sandboxes/${machine}/home/user/workspace/app`,
        );
        expect(roots.toUserPath(`/sandboxes/${machine}/home/user/workspace/app`)).toBe(
          "/home/user/workspace/app",
        );
      }
      expect(roots.toUserPath("/home/user/workspace/app")).toBe("/home/user/workspace/app");
      // A path on a machine needs no call to Paddock.
      expect(calls).toEqual([]);
    }).pipe(resetPaddock),
  );

  it.effect("puts a typed path on the oldest machine, readying it once", () =>
    Effect.gen(function* () {
      const { calls } = fakeProject([MIGRATED, FIRST, OTHER_APP]);
      const roots = makeSandboxWorkspaceRoots();
      expect(yield* roots.toStoredRoot(" demo ")).toBe(
        `/sandboxes/${FIRST.id}/home/user/workspace/demo`,
      );
      expect(yield* roots.toStoredRoot("~/src/app")).toBe(
        `/sandboxes/${FIRST.id}/home/user/src/app`,
      );
      expect(calls).toEqual(["list", `exec ${FIRST.id}`]);
    }).pipe(resetPaddock),
  );

  it.effect("creates the first machine for a typed path when the user has none", () =>
    Effect.gen(function* () {
      const { agents, calls } = fakeProject([OTHER_APP]);
      const roots = makeSandboxWorkspaceRoots();
      const created = agentId(50);
      expect(yield* roots.toStoredRoot("demo")).toBe(
        `/sandboxes/${created}/home/user/workspace/demo`,
      );
      expect(agents.get(created)?.metadata).toEqual({
        app: "paddock-code",
        machineName: "Machine 1",
      });
      expect(calls).toEqual(["list", `create ${created} Machine 1`, `exec ${created}`]);
    }).pipe(resetPaddock),
  );

  it.effect("reports a failure to list the machines as the add's error", () =>
    Effect.gen(function* () {
      setPaddockApiForTesting({
        agents: {
          list: async function* () {
            yield* [];
            throw new FakePaddockError(503, "unavailable", "Paddock is down");
          },
        },
      } as never);
      const error = yield* Effect.flip(makeSandboxWorkspaceRoots().toStoredRoot("demo"));
      expect(error.message).toBe("Padcode could not list your machines: Paddock is down.");
    }).pipe(resetPaddock),
  );

  it.effect("tells a path in a deleted agent's sandbox from one in a live sandbox", () =>
    Effect.gen(function* () {
      const DELETED = agentId(9);
      const DOWN = agentId(8);
      setPaddockApiForTesting({
        agents: {
          get: async (id: string) => {
            if (id === DELETED) throw new FakePaddockError(404, "not_found", "no agent");
            if (id === DOWN) throw new FakePaddockError(503, "unavailable", "Paddock is down");
            return { id };
          },
        },
      } as never);
      const roots = makeSandboxWorkspaceRoots();
      expect(yield* roots.isInDeletedSandbox(`/sandboxes/${DELETED}/home/user/workspace/x`)).toBe(
        true,
      );
      expect(yield* roots.isInDeletedSandbox(`/sandboxes/${FIRST.id}/home/user/workspace/x`)).toBe(
        false,
      );
      expect(yield* roots.isInDeletedSandbox(`/sandboxes/${DOWN}/home/user/workspace/x`)).toBe(
        false,
      );
      expect(yield* roots.isInDeletedSandbox("/home/user/workspace/x")).toBe(false);
    }).pipe(resetPaddock),
  );
});

describe("makeSandboxWorkspaceRoots machines", () => {
  it.effect("lists the existing Padcode agents as machines, oldest first", () =>
    Effect.gen(function* () {
      fakeProject([MIGRATED, OTHER_APP, FIRST]);
      const machines = yield* makeSandboxWorkspaceRoots().listMachines;
      expect(machines).toEqual([
        { id: FIRST.id, name: "Machine 1", createdAt: FIRST.createdAt },
        { id: MIGRATED.id, name: "Machine 2", createdAt: MIGRATED.createdAt },
      ]);
    }).pipe(resetPaddock),
  );

  it.effect("creates the first machine when listing finds none", () =>
    Effect.gen(function* () {
      const { calls } = fakeProject();
      const roots = makeSandboxWorkspaceRoots();
      const machines = yield* roots.listMachines;
      expect(machines.map((machine) => [machine.id, machine.name])).toEqual([
        [agentId(50), "Machine 1"],
      ]);
      expect(yield* roots.listMachines).toEqual(machines);
      expect(calls).toEqual([
        "list",
        `create ${agentId(50)} Machine 1`,
        `exec ${agentId(50)}`,
        "list",
      ]);
    }).pipe(resetPaddock),
  );

  it.effect("creates, renames and deletes machines", () =>
    Effect.gen(function* () {
      const { agents, calls } = fakeProject([FIRST]);
      const roots = makeSandboxWorkspaceRoots();

      const second = yield* roots.createMachine();
      expect(second.name).toBe("Machine 2");
      const named = yield* roots.createMachine("  GPU box ");
      expect(named.name).toBe("GPU box");
      expect(calls.filter((call) => call.startsWith("exec"))).toEqual([
        `exec ${second.id}`,
        `exec ${named.id}`,
      ]);

      expect((yield* roots.renameMachine(FIRST.id, " Laptop ")).name).toBe("Laptop");
      expect(agents.get(FIRST.id)?.metadata).toEqual({
        app: "paddock-code",
        workspace: "default",
        machineName: "Laptop",
      });

      yield* roots.deleteMachine(second.id);
      expect(agents.has(second.id)).toBe(false);
      expect((yield* roots.listMachines).map((machine) => machine.name)).toEqual([
        "Laptop",
        "GPU box",
      ]);
      expect((yield* roots.createMachine()).name).toBe("Machine 3");
    }).pipe(resetPaddock),
  );

  it.effect("refuses to rename or delete an agent that is not a machine", () =>
    Effect.gen(function* () {
      const { agents, calls } = fakeProject([FIRST, OTHER_APP]);
      const roots = makeSandboxWorkspaceRoots();
      const renameError = yield* Effect.flip(roots.renameMachine(OTHER_APP.id, "x"));
      expect(renameError.message).toContain("is not a Padcode machine");
      const deleteError = yield* Effect.flip(roots.deleteMachine(OTHER_APP.id));
      expect(deleteError.message).toContain("is not a Padcode machine");
      expect(agents.has(OTHER_APP.id)).toBe(true);
      expect(calls.some((call) => call.startsWith("delete") || call.startsWith("update"))).toBe(
        false,
      );
      const emptyName = yield* Effect.flip(roots.renameMachine(FIRST.id, "  "));
      expect(emptyName.message).toBe("Padcode could not rename the machine: the name is empty.");
    }).pipe(resetPaddock),
  );

  it.effect("moves typed paths to the next oldest machine after the first is deleted", () =>
    Effect.gen(function* () {
      fakeProject([FIRST, MIGRATED]);
      const roots = makeSandboxWorkspaceRoots();
      expect(yield* roots.toStoredRoot("demo")).toBe(
        `/sandboxes/${FIRST.id}/home/user/workspace/demo`,
      );
      yield* roots.deleteMachine(FIRST.id);
      expect(yield* roots.toStoredRoot("demo")).toBe(
        `/sandboxes/${MIGRATED.id}/home/user/workspace/demo`,
      );
    }).pipe(resetPaddock),
  );
});
