import type { Agent } from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

vi.mock("../lib/appState", () => ({ isAppActive: () => true }));
vi.mock("./paddockClient", () => ({ readPaddockClient: vi.fn() }));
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
import { agentAccessAtom } from "./agentFiles";

const environmentId = EnvironmentId.make("agt_mobile_files");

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
