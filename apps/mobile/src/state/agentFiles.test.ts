import type { Agent } from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const fake = vi.hoisted(() => ({ list: vi.fn() }));

vi.mock("../lib/appState", () => ({ isAppActive: () => true }));
vi.mock("./paddockClient", () => ({
  readPaddockClient: () => ({ agent: () => ({ files: { list: fake.list } }) }),
}));
vi.mock("../padcodeApi", () => ({
  execInAgent: vi.fn(),
  isPadcodeApiError: () => false,
}));
vi.mock("./agents", async () => {
  const reactivity = await import("effect/reactivity");
  return {
    agentEnvironmentsAtom: reactivity.Atom.make(
      reactivity.AsyncResult.initial<ReadonlyArray<{ readonly environmentId: string }>, Error>(),
    ),
  };
});
vi.mock("./atom-registry", async () => {
  const reactivity = await import("effect/reactivity");
  return { appAtomRegistry: reactivity.AtomRegistry.make() };
});

import { agentEnvironmentsAtom } from "./agents";
import { agentAccessAtom, agentFileMetadata } from "./agentFiles";

const environmentId = EnvironmentId.make("agt_mobile_files");

async function* entries(...items: ReadonlyArray<Record<string, unknown>>) {
  yield* items;
}

beforeEach(() => fake.list.mockReset());

it("reads what a path is from its folder's listing", async () => {
  fake.list.mockImplementation(() =>
    entries(
      { path: "/home/user/workspace/src", type: "directory", size: 0, targetType: null },
      { path: "/home/user/workspace/a.md", type: "file", size: 12, targetType: null },
    ),
  );
  const registry = AtomRegistry.make();
  const read = async (path: string) => {
    const atom = agentFileMetadata({ environmentId, input: { path } });
    const release = registry.mount(atom);
    await vi.waitFor(() => expect(registry.get(atom)._tag).not.toBe("Initial"));
    const result = registry.get(atom);
    release();
    return result;
  };

  expect(AsyncResult.getOrElse(await read("/home/user/workspace/src"), () => null)).toEqual({
    kind: "directory",
    byteLength: 0,
  });
  expect(AsyncResult.getOrElse(await read("/home/user/workspace/a.md"), () => null)).toEqual({
    kind: "file",
    byteLength: 12,
  });
  expect(fake.list).toHaveBeenCalledWith(
    { path: "/home/user/workspace", limit: 200 },
    expect.anything(),
  );
  expect((await read("/home/user/workspace/gone.txt"))._tag).toBe("Failure");
});

it("opens an agent's files and terminals only when the agent is in the user's list", () => {
  const registry = AtomRegistry.make();
  expect(registry.get(agentAccessAtom(environmentId))).toMatchObject({
    canRead: false,
    isPending: true,
  });
  registry.set(
    agentEnvironmentsAtom as unknown as Atom.Writable<
      AsyncResult.AsyncResult<ReadonlyArray<{ readonly environmentId: string; agent?: Agent }>>
    >,
    AsyncResult.success([{ environmentId: "agt_other" }]),
  );
  expect(registry.get(agentAccessAtom(environmentId))).toMatchObject({
    canRead: false,
    canOperate: false,
    isPending: false,
  });
  registry.set(
    agentEnvironmentsAtom as unknown as Atom.Writable<
      AsyncResult.AsyncResult<ReadonlyArray<{ readonly environmentId: string }>>
    >,
    AsyncResult.success([{ environmentId }]),
  );
  expect(registry.get(agentAccessAtom(environmentId))).toEqual({
    canRead: true,
    canOperate: true,
    isPending: false,
    error: null,
  });
});
