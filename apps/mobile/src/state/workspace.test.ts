import type { Session } from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("./agents", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    agentDirectoryAtom: Atom.make(
      AsyncResult.success([
        { environmentId: "agt_a", machineLabel: "A" },
        { environmentId: "agt_b", machineLabel: "B" },
      ]),
    ),
    agentListAtom: Atom.make({
      isReady: true,
      entries: new Map([
        ["agt_a", { enabled: true }],
        ["agt_b", { enabled: true }],
      ]),
    }),
  };
});
vi.mock("./paddockClient", () => ({ readPaddockClient: vi.fn() }));
vi.mock("../connection/catalog", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentCatalog: { networkStatusValueAtom: Atom.make("online") } };
});

const {
  agentHarnessesAtom,
  agentSessionsAtom,
  agentSessionsErrorAtom,
  agentSessionsFirstErrorAtom,
  agentSessionsListedAtom,
  agentSessionsLoadedAtom,
  sessionHarnessAtom,
  sessionModelAtom,
} = await import("./paddockSessions");
const { workspaceStateAtom } = await import("./workspace");

const AGENT_A = EnvironmentId.make("agt_a");
const AGENT_B = EnvironmentId.make("agt_b");

const session = (id: string, harness: string, model: string | null = null) =>
  ({ id, harness, config: { model } }) as unknown as Session;

function withRegistry(run: (registry: AtomRegistry.AtomRegistry) => void) {
  const registry = AtomRegistry.make();
  try {
    run(registry);
  } finally {
    registry.dispose();
  }
}

describe("agent session lists", () => {
  it("settles once every agent has listed or failed, so one failing agent does not hold the rest", () => {
    withRegistry((registry) => {
      expect(registry.get(agentSessionsLoadedAtom)).toBe(false);
      registry.set(agentSessionsAtom(AGENT_A), [session("ses_1", "codex")]);
      expect(registry.get(agentSessionsLoadedAtom)).toBe(false);
      registry.set(agentSessionsErrorAtom(AGENT_B), "Paddock request failed (500)");
      expect(registry.get(agentSessionsLoadedAtom)).toBe(true);
      expect(registry.get(agentSessionsListedAtom)).toBe(true);
      expect(registry.get(agentSessionsFirstErrorAtom)).toBe("Paddock request failed (500)");

      const state = registry.get(workspaceStateAtom);
      expect(state.hasSyncingConnectedEnvironment).toBe(false);
      expect(state.hasLoadedShellSnapshot).toBe(true);
      expect(state.shellSnapshotError).toBe("Paddock request failed (500)");
      expect(state.connectionError).toBe("Paddock request failed (500)");
      expect(state.connectionState).toBe("connected");

      registry.set(agentSessionsErrorAtom(AGENT_B), null);
      registry.set(agentSessionsAtom(AGENT_B), []);
      expect(registry.get(workspaceStateAtom).connectionError).toBeNull();
    });
  });

  it("reports the machines unreachable when every agent's list failed", () => {
    withRegistry((registry) => {
      registry.set(agentSessionsErrorAtom(AGENT_A), "timeout");
      registry.set(agentSessionsErrorAtom(AGENT_B), "timeout");
      expect(registry.get(agentSessionsListedAtom)).toBe(false);
      const state = registry.get(workspaceStateAtom);
      expect(state.hasLoadedShellSnapshot).toBe(false);
      expect(state.hasSyncingConnectedEnvironment).toBe(false);
      expect(state.connectionState).toBe("error");
      expect(state.connectionError).toBe("timeout");
    });
  });

  it("reads a session's harness and model, and an agent's harnesses", () => {
    withRegistry((registry) => {
      registry.set(agentSessionsAtom(AGENT_A), [
        session("ses_1", "codex", "gpt-5.4"),
        session("ses_2", "claude-code"),
        session("ses_3", "codex"),
      ]);
      expect(registry.get(sessionHarnessAtom(AGENT_A, "ses_2"))).toBe("claude-code");
      expect(registry.get(sessionModelAtom(AGENT_A, "ses_1"))).toBe("gpt-5.4");
      expect(registry.get(sessionModelAtom(AGENT_A, "ses_2"))).toBeNull();
      expect(registry.get(sessionHarnessAtom(AGENT_A, "ses_9"))).toBeNull();
      expect(registry.get(agentHarnessesAtom(AGENT_A))).toBe("claude-code,codex");
      expect(registry.get(agentHarnessesAtom(AGENT_B))).toBe("");
    });
  });
});
