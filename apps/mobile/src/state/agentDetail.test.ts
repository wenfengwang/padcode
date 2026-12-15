import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  registry: undefined as unknown as AtomRegistry.AtomRegistry,
  harnessCalls: 0,
  modelCalls: [] as string[],
  models: new Map<string, number>(),
}));

vi.mock("./atom-registry", () => ({
  get appAtomRegistry() {
    return harness.registry;
  },
}));
vi.mock("./paddockClient", () => ({
  readPaddockClient: () => ({
    agent: () => ({
      harnesses: async () => {
        harness.harnessCalls += 1;
        return { harnesses: [{ harness: "claude-code" }, { harness: "codex" }] };
      },
    }),
  }),
}));
vi.mock("./paddockProviders", () => {
  const family = Atom.family((key: string) =>
    Atom.make(() => {
      const harnessName = key.split("|")[1]!;
      harness.modelCalls.push(harnessName);
      const count = harness.models.get(harnessName);
      return count === undefined
        ? AsyncResult.initial(true)
        : AsyncResult.success({ models: Array.from({ length: count }), checkedAt: "" });
    }),
  );
  return {
    harnessModelsAtom: (agentId: string, harnessName: string) =>
      family(`${agentId}|${harnessName}`),
  };
});
vi.mock("../padcodeApi", () => ({
  fetchPadcodeTemplate: vi.fn(),
  toPadcodeApiError: (cause: unknown) => cause,
}));

import { agentHarnessRowsAtom, refreshAgentHarnesses } from "./agentDetail";

const agentId = EnvironmentId.make("agt_rows");

beforeEach(() => {
  harness.registry = AtomRegistry.make();
  harness.harnessCalls = 0;
  harness.modelCalls = [];
  harness.models = new Map([["claude-code", 12]]);
});

async function settledRows(agent: EnvironmentId | null) {
  const atom = agentHarnessRowsAtom(agent);
  const unmount = harness.registry.mount(atom);
  await vi.waitFor(() => expect(AsyncResult.isSuccess(harness.registry.get(atom))).toBe(true));
  const result = harness.registry.get(atom);
  unmount();
  return AsyncResult.isSuccess(result) ? result.value : [];
}

it("lists each harness of the agent with its name, icon provider and model count", async () => {
  const rows = await settledRows(agentId);
  expect(
    rows.map((row) => [row.provider.displayName, row.provider.iconDriverKind, row.modelCount]),
  ).toEqual([
    ["Claude Code", "claudeAgent", 12],
    ["Codex", "codex", null],
  ]);
  expect(harness.harnessCalls).toBe(1);
});

it("asks Paddock nothing without an agent", async () => {
  expect(await settledRows(null)).toEqual([]);
  expect(harness.harnessCalls).toBe(0);
  expect(harness.modelCalls).toEqual([]);
});

it("Refresh reads the agent's harnesses and each harness's models again", async () => {
  const atom = agentHarnessRowsAtom(agentId);
  const unmount = harness.registry.mount(atom);
  try {
    await vi.waitFor(() => expect(AsyncResult.isSuccess(harness.registry.get(atom))).toBe(true));
    harness.modelCalls = [];
    refreshAgentHarnesses(agentId);
    await vi.waitFor(() => expect(harness.harnessCalls).toBe(2));
    expect(harness.modelCalls).toEqual(expect.arrayContaining(["claude-code", "codex"]));
  } finally {
    unmount();
  }
});
