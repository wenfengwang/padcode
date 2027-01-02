import type { AgentHarness } from "@paddockai/client";
import { paddockTestModel } from "@t3tools/client-runtime/testing/paddock-model";
import type { AgentModelCatalog } from "@t3tools/client-runtime/agents/models";
import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  registry: undefined as unknown as AtomRegistry.AtomRegistry,
  reloads: [] as string[],
}));

const harnessEntry = (name: string): AgentHarness => ({
  harness: name,
  commands: null,
  subagents: null,
  checkedAt: null,
});
const model = (name: string, harnesses: string[]) => ({
  ...paddockTestModel(name, "anthropic"),
  harnesses,
});

const catalogAtom = Atom.make<AsyncResult.AsyncResult<AgentModelCatalog, never>>(
  AsyncResult.initial(true),
);

vi.mock("./atom-registry", () => ({
  get appAtomRegistry() {
    return harness.registry;
  },
}));
vi.mock("./agents", () => ({
  agentModelCatalogAtom: () => catalogAtom,
  reloadAgentModels: (_registry: unknown, agentId: string) => harness.reloads.push(agentId),
}));
vi.mock("../padcodeApi", () => ({
  fetchPadcodeTemplate: vi.fn(),
  toPadcodeApiError: (cause: unknown) => cause,
}));

import { agentHarnessRowsAtom, refreshAgentHarnesses } from "./agentDetail";

const agentId = EnvironmentId.make("agt_rows");

beforeEach(() => {
  harness.registry = AtomRegistry.make();
  harness.reloads = [];
});

it("lists each harness of the agent with its name, icon provider and model count", () => {
  harness.registry.set(
    catalogAtom,
    AsyncResult.success({
      harnesses: [
        { harness: "claude-code", probe: harnessEntry("claude-code") },
        { harness: "codex", probe: harnessEntry("codex") },
      ],
      models: [model("both", ["claude-code", "codex"]), model("one", ["claude-code"])],
      defaultModel: null,
      failingProviders: [],
    }),
  );
  const result = harness.registry.get(agentHarnessRowsAtom(agentId));
  const rows = AsyncResult.isSuccess(result) ? result.value : [];
  expect(
    rows.map((row) => [row.provider.displayName, row.provider.iconDriverKind, row.modelCount]),
  ).toEqual([
    ["Claude Code", "claudeAgent", 2],
    ["Codex", "codex", 1],
  ]);
});

it("has no model count when the models could not be read", () => {
  harness.registry.set(
    catalogAtom,
    AsyncResult.success({
      harnesses: [{ harness: "codex", probe: harnessEntry("codex") }],
      models: null,
      defaultModel: null,
      failingProviders: [],
    }),
  );
  const result = harness.registry.get(agentHarnessRowsAtom(agentId));
  expect(AsyncResult.isSuccess(result) && result.value.map((row) => row.modelCount)).toEqual([
    null,
  ]);
});

it("lists nothing without an agent", () => {
  const result = harness.registry.get(agentHarnessRowsAtom(null));
  expect(AsyncResult.isSuccess(result) ? result.value : null).toEqual([]);
});

it("Refresh reads the agent's model catalog again", () => {
  refreshAgentHarnesses(agentId);
  expect(harness.reloads).toEqual([agentId]);
});
