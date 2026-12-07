import { setPaddockApiForTesting } from "@t3tools/provider-paddock/sandbox";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import { FakePaddockError } from "./testing/FakePaddock.ts";
import {
  machineIdOf,
  machinesInUse,
  makeSandboxWorkspaceRoots,
  sandboxPathOf,
  toStoredRoot,
  toUserPath,
} from "./workspaceAgent.ts";

const agentId = (n: number) => `agt_01kdvdna00ez2s2shpna0s9f${String(n).padStart(2, "0")}`;

interface FakeAgent {
  id: string;
  metadata: Record<string, unknown>;
  createdAt: string;
}

function fakeProject(initial: ReadonlyArray<FakeAgent> = [], onCreate?: () => void) {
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
        onCreate?.();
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

const REPO: FakeAgent = {
  id: agentId(1),
  metadata: { app: "paddock-code", repo: "https://github.com/octocat/Hello-World.git" },
  createdAt: "2026-11-20T00:00:00Z",
};
const DEFAULT: FakeAgent = {
  id: agentId(2),
  metadata: { app: "paddock-code", workspace: "default" },
  createdAt: "2026-12-01T00:00:00Z",
};
const MIGRATED: FakeAgent = {
  id: agentId(3),
  metadata: { app: "paddock-code", migratedFrom: "paddock-0.0" },
  createdAt: "2026-12-05T00:00:00Z",
};
const OTHER_APP: FakeAgent = {
  id: agentId(4),
  metadata: { app: "something-else" },
  createdAt: "2026-11-01T00:00:00Z",
};

const rootOn = (machineId: string, path = "/home/user/workspace/app") =>
  `/sandboxes/${machineId}${path}`;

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

describe("workspace roots", () => {
  it("keeps a path on the machine it names, `..` included, and puts a typed path on the given one", () => {
    for (const machine of [DEFAULT.id, MIGRATED.id]) {
      expect(toStoredRoot(` /sandboxes/${machine}/../../etc `, REPO.id)).toBe(
        `/sandboxes/${machine}/etc`,
      );
      expect(toStoredRoot(rootOn(machine), REPO.id)).toBe(rootOn(machine));
      expect(toUserPath(rootOn(machine))).toBe("/home/user/workspace/app");
      expect(machineIdOf(` ${rootOn(machine)}`)).toBe(machine);
    }
    expect(toStoredRoot(" demo ", MIGRATED.id)).toBe(
      rootOn(MIGRATED.id, "/home/user/workspace/demo"),
    );
    expect(toStoredRoot("~/src/app", MIGRATED.id)).toBe(rootOn(MIGRATED.id, "/home/user/src/app"));
    expect(toStoredRoot("~", MIGRATED.id)).toBe(rootOn(MIGRATED.id, "/home/user"));
    expect(toUserPath("/home/user/workspace/app")).toBe("/home/user/workspace/app");
    expect(machineIdOf("/home/user/workspace/app")).toBeUndefined();
  });

  it("lists the machines workspaces are on, the latest updated first", () => {
    expect(
      machinesInUse([
        { workspaceRoot: rootOn(DEFAULT.id), updatedAt: "2026-12-02T00:00:00Z" },
        { workspaceRoot: rootOn(MIGRATED.id, "/x"), updatedAt: "2026-12-06T00:00:00Z" },
        { workspaceRoot: "/home/user/local", updatedAt: "2026-12-07T00:00:00Z" },
        { workspaceRoot: rootOn(MIGRATED.id, "/y"), updatedAt: "2026-12-03T00:00:00Z" },
      ]),
    ).toEqual([MIGRATED.id, DEFAULT.id]);
  });
});

describe("makeSandboxWorkspaceRoots first machine", () => {
  it.effect("is the machine the workspaces are on, even when a repo agent is older", () =>
    Effect.gen(function* () {
      const { agents, calls } = fakeProject([REPO, OTHER_APP, MIGRATED]);
      const roots = makeSandboxWorkspaceRoots();
      expect(yield* roots.firstMachine([MIGRATED.id])).toBe(MIGRATED.id);
      expect(yield* roots.firstMachine([MIGRATED.id])).toBe(MIGRATED.id);
      yield* roots.ready(MIGRATED.id);
      yield* roots.ready(MIGRATED.id);
      expect(calls).toEqual(["list", "list", `exec ${MIGRATED.id}`]);
      expect(yield* roots.listMachines([MIGRATED.id])).toEqual([
        { id: MIGRATED.id, name: "Machine 1", createdAt: MIGRATED.createdAt },
      ]);
      expect(agents.get(MIGRATED.id)?.metadata).toEqual({
        app: "paddock-code",
        migratedFrom: "paddock-0.0",
        machineName: "Machine 1",
      });
      expect(agents.get(REPO.id)?.metadata).toEqual(REPO.metadata);
    }).pipe(resetPaddock),
  );

  it.effect("lists a repo agent only while a workspace is on it", () =>
    Effect.gen(function* () {
      fakeProject([REPO, MIGRATED]);
      const roots = makeSandboxWorkspaceRoots();
      expect((yield* roots.listMachines([MIGRATED.id, REPO.id])).map((m) => m.id)).toEqual([
        MIGRATED.id,
        REPO.id,
      ]);
      expect((yield* roots.listMachines([])).map((m) => m.id)).toEqual([MIGRATED.id]);
    }).pipe(resetPaddock),
  );

  it.effect("is the default workspace agent, else the oldest, when no workspace says", () =>
    Effect.gen(function* () {
      const OLDEST = { ...MIGRATED, id: agentId(5), createdAt: "2026-11-25T00:00:00Z" };
      fakeProject([OLDEST, MIGRATED, DEFAULT, REPO]);
      const roots = makeSandboxWorkspaceRoots();
      expect(yield* roots.findFirstMachine([])).toBe(DEFAULT.id);
      expect((yield* roots.listMachines([])).map((m) => m.id)).toEqual([
        DEFAULT.id,
        OLDEST.id,
        MIGRATED.id,
      ]);
      fakeProject([MIGRATED, OLDEST]);
      expect(yield* roots.findFirstMachine([])).toBe(OLDEST.id);
    }).pipe(resetPaddock),
  );

  it.effect("is created, once, on first use when the user has no machine", () =>
    Effect.gen(function* () {
      const { agents, calls } = fakeProject([OTHER_APP, REPO]);
      const roots = makeSandboxWorkspaceRoots();
      const created = agentId(50);
      expect(yield* roots.findFirstMachine([])).toBeUndefined();
      expect(yield* roots.firstMachine([])).toBe(created);
      expect(agents.get(created)?.metadata).toEqual({
        app: "paddock-code",
        machineName: "Machine 1",
      });
      expect(calls).toEqual(["list", "list", "list", `create ${created} Machine 1`, "list"]);
      expect(yield* roots.firstMachine([])).toBe(created);
      expect(agents.size).toBe(3);
    }).pipe(resetPaddock),
  );

  it.effect("keeps the older machine when another server created one at the same time", () =>
    Effect.gen(function* () {
      const racer = { ...DEFAULT, id: agentId(6), metadata: { app: "paddock-code" } };
      const project = fakeProject([], () => {
        if (!project.agents.has(racer.id)) project.agents.set(racer.id, { ...racer });
      });
      const roots = makeSandboxWorkspaceRoots();
      expect(yield* roots.firstMachine([])).toBe(racer.id);
      expect([...project.agents.keys()]).toEqual([racer.id]);
      expect(project.calls).toContain(`delete ${agentId(50)}`);
      expect(project.calls).not.toContain(`delete ${racer.id}`);
    }).pipe(resetPaddock),
  );

  it.effect("is found again when the one in use is deleted elsewhere", () =>
    Effect.gen(function* () {
      const { agents } = fakeProject([DEFAULT, MIGRATED]);
      const roots = makeSandboxWorkspaceRoots();
      expect(yield* roots.firstMachine([])).toBe(DEFAULT.id);
      agents.delete(DEFAULT.id);
      expect(yield* roots.firstMachine([DEFAULT.id])).toBe(MIGRATED.id);
    }).pipe(resetPaddock),
  );

  it.effect("puts a root on its own machine, or on the first one once that is deleted", () =>
    Effect.gen(function* () {
      const { agents } = fakeProject([DEFAULT, MIGRATED]);
      const roots = makeSandboxWorkspaceRoots();
      expect(yield* roots.machineFor(rootOn(MIGRATED.id), [DEFAULT.id])).toBe(MIGRATED.id);
      expect(yield* roots.machineFor("/home/user/workspace/app", [MIGRATED.id])).toBe(MIGRATED.id);
      expect(yield* roots.machineFor(undefined, [])).toBe(DEFAULT.id);
      agents.delete(MIGRATED.id);
      expect(yield* roots.machineFor(rootOn(MIGRATED.id), [MIGRATED.id])).toBe(DEFAULT.id);
    }).pipe(resetPaddock),
  );

  it.effect("reports a failure to list the machines", () =>
    Effect.gen(function* () {
      setPaddockApiForTesting({
        agents: {
          list: async function* () {
            yield* [];
            throw new FakePaddockError(503, "unavailable", "Paddock is down");
          },
        },
      } as never);
      const error = yield* Effect.flip(makeSandboxWorkspaceRoots().firstMachine([]));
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
      expect(yield* roots.isInDeletedSandbox(rootOn(DELETED))).toBe(true);
      expect(yield* roots.isInDeletedSandbox(rootOn(DEFAULT.id))).toBe(false);
      expect(yield* roots.isInDeletedSandbox(rootOn(DOWN))).toBe(false);
      expect(yield* roots.isInDeletedSandbox("/home/user/workspace/x")).toBe(false);
    }).pipe(resetPaddock),
  );
});

describe("makeSandboxWorkspaceRoots machines", () => {
  it.effect("names unnamed machines once and keeps the names when the order changes", () =>
    Effect.gen(function* () {
      const { calls } = fakeProject([DEFAULT, OTHER_APP, MIGRATED]);
      const roots = makeSandboxWorkspaceRoots();
      const named = yield* roots.listMachines([]);
      expect(named).toEqual([
        { id: DEFAULT.id, name: "Machine 1", createdAt: DEFAULT.createdAt },
        { id: MIGRATED.id, name: "Machine 2", createdAt: MIGRATED.createdAt },
      ]);
      expect(calls.filter((call) => call.startsWith("update"))).toHaveLength(2);
      calls.length = 0;
      expect(yield* roots.listMachines([MIGRATED.id])).toEqual([named[1], named[0]]);
      expect(calls).toEqual(["list"]);
    }).pipe(resetPaddock),
  );

  it.effect("lists without creating anything, even when the user has no machine", () =>
    Effect.gen(function* () {
      const { calls } = fakeProject([OTHER_APP]);
      expect(yield* makeSandboxWorkspaceRoots().listMachines([])).toEqual([]);
      expect(calls).toEqual(["list"]);
    }).pipe(resetPaddock),
  );

  it.effect("creates, renames and deletes machines", () =>
    Effect.gen(function* () {
      const { agents, calls } = fakeProject([DEFAULT]);
      const roots = makeSandboxWorkspaceRoots();

      const second = yield* roots.createMachine([]);
      expect(second.name).toBe("Machine 2");
      const named = yield* roots.createMachine([], "  GPU box ");
      expect(named.name).toBe("GPU box");
      expect(calls.some((call) => call.startsWith("exec"))).toBe(false);

      expect((yield* roots.renameMachine(DEFAULT.id, " Laptop ")).name).toBe("Laptop");
      expect(agents.get(DEFAULT.id)?.metadata).toEqual({
        app: "paddock-code",
        workspace: "default",
        machineName: "Laptop",
      });

      yield* roots.deleteMachine(second.id);
      expect(agents.has(second.id)).toBe(false);
      expect((yield* roots.listMachines([])).map((machine) => machine.name)).toEqual([
        "Laptop",
        "GPU box",
      ]);
      expect((yield* roots.createMachine([])).name).toBe("Machine 3");
    }).pipe(resetPaddock),
  );

  it.effect("names a new machine after the machines in use, repo agents included", () =>
    Effect.gen(function* () {
      fakeProject([REPO, MIGRATED]);
      const roots = makeSandboxWorkspaceRoots();
      expect((yield* roots.createMachine([REPO.id])).name).toBe("Machine 3");
      expect((yield* roots.listMachines([REPO.id])).map((machine) => machine.name)).toEqual([
        "Machine 1",
        "Machine 2",
        "Machine 3",
      ]);
    }).pipe(resetPaddock),
  );

  it.effect("deletes the last machine without making another", () =>
    Effect.gen(function* () {
      const { agents, calls } = fakeProject([DEFAULT]);
      const roots = makeSandboxWorkspaceRoots();
      yield* roots.deleteMachine(DEFAULT.id);
      expect(yield* roots.listMachines([DEFAULT.id])).toEqual([]);
      expect(agents.size).toBe(0);
      expect(calls.some((call) => call.startsWith("create"))).toBe(false);
    }).pipe(resetPaddock),
  );

  it.effect("refuses to rename or delete an agent that is not a machine", () =>
    Effect.gen(function* () {
      const { agents, calls } = fakeProject([DEFAULT, OTHER_APP]);
      const roots = makeSandboxWorkspaceRoots();
      const renameError = yield* Effect.flip(roots.renameMachine(OTHER_APP.id, "x"));
      expect(renameError.message).toContain("is not a Padcode machine");
      const deleteError = yield* Effect.flip(roots.deleteMachine(OTHER_APP.id));
      expect(deleteError.message).toContain("is not a Padcode machine");
      expect(agents.has(OTHER_APP.id)).toBe(true);
      expect(calls.some((call) => call.startsWith("delete") || call.startsWith("update"))).toBe(
        false,
      );
      const emptyName = yield* Effect.flip(roots.renameMachine(DEFAULT.id, "  "));
      expect(emptyName.message).toBe("Padcode could not rename the machine: the name is empty.");
    }).pipe(resetPaddock),
  );
});
