import {
  AGENT_CAPABILITIES,
  type AgentCapabilities,
} from "@t3tools/client-runtime/agents/capabilities";
import { EnvironmentId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const agents = vi.hoisted(() => ({ capabilities: new Map<string, unknown>() }));

vi.mock(import("./agents"), async () => {
  const { Atom: Atoms } = await import("effect/reactivity");
  return {
    agentEnvironmentIdsAtom: Atoms.make(() => new Set(agents.capabilities.keys())) as never,
    agentCapabilitiesAtom: ((environmentId: string) =>
      Atoms.make(agents.capabilities.get(environmentId) ?? null)) as never,
  };
});

import { threadRowPermissionsAtom } from "./thread-row-permissions-atom";

it("offers Share with guest on the rows of an agent that shares", () => {
  const sharing: AgentCapabilities = AGENT_CAPABILITIES;
  agents.capabilities = new Map<string, unknown>([
    ["agt_share", sharing],
    ["agt_private", { ...sharing, guestSharing: false }],
  ]);
  const registry = AtomRegistry.make();
  try {
    const permissions = registry.get(threadRowPermissionsAtom);
    expect(permissions.get(EnvironmentId.make("agt_share"))).toEqual({
      canOperateThread: true,
      triageOnly: false,
      canShareWithGuest: true,
    });
    expect(permissions.get(EnvironmentId.make("agt_private"))?.canShareWithGuest).toBe(false);
  } finally {
    registry.dispose();
  }
});
