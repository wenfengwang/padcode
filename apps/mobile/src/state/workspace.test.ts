import type { Session } from "@paddockai/client";
import {
  type AgentSessionList,
  sessionListFailureInScope,
} from "@t3tools/client-runtime/agents/session-lists";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { type Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

vi.mock("./agents", async () => {
  const { AsyncResult, Atom } = await import("effect/reactivity");
  return {
    agentDirectoryAtom: Atom.make(
      AsyncResult.success([
        { environmentId: "agt_a", displayName: "A" },
        { environmentId: "agt_b", displayName: "B" },
      ]),
    ),
    agentListAtom: Atom.make({
      isReady: true,
      entries: new Map([
        ["agt_a", { enabled: true }],
        ["agt_b", { enabled: true }],
      ]),
    }),
    agentScopeAtom: () => Atom.make(null),
    agentUnavailableAtom: () => Atom.make(false),
    agentEntryAtom: Atom.family((id: string) =>
      Atom.make({ displayName: id === "agt_a" ? "Agent A" : "Agent B" }),
    ),
  };
});
vi.mock("./sandboxActivity", () => ({ sandboxActivity: { observe: () => {} } }));
vi.mock("./paddockClient", () => ({
  whenPaddockClient: () => new Promise(() => {}),
  readPaddockClient: vi.fn(),
}));
vi.mock("../connection/catalog", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentCatalog: { networkStatusValueAtom: Atom.make("online") } };
});

const {
  agentHarnessesAtom,
  agentSessionListAtom,
  agentSessionListsAnsweredAtom,
  agentSessionsListedAtom,
  failedAgentSessionListsAtom,
  sessionHarnessAtom,
  sessionModelAtom,
} = await import("./paddockSessions");
const { sessionListFailureAtom, workspaceStateAtom } = await import("./workspace");

/** The tests stand in for the list's driver, the only writer of a session list. */
const listOf = (environmentId: EnvironmentId) =>
  agentSessionListAtom(environmentId) as unknown as Atom.Writable<AgentSessionList>;

const AGENT_A = EnvironmentId.make("agt_a");
const AGENT_B = EnvironmentId.make("agt_b");

const session = (id: string, harness: string, model: string | null = null) =>
  ({ id, harness, config: { model } }) as unknown as Session;

const read = (sessions: ReadonlyArray<Session>) => ({ sessions, read: { state: "read" } }) as const;

const failed = (error: string) => ({ sessions: null, read: { state: "failed", error } }) as const;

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
      expect(registry.get(agentSessionListsAnsweredAtom)).toBe(false);
      registry.set(listOf(AGENT_A), read([session("ses_1", "codex")]));
      expect(registry.get(agentSessionListsAnsweredAtom)).toBe(false);
      registry.set(listOf(AGENT_B), failed("Paddock request failed (500)"));
      expect(registry.get(agentSessionListsAnsweredAtom)).toBe(true);
      expect(registry.get(agentSessionsListedAtom)).toBe(true);
      expect(registry.get(sessionListFailureAtom)).toBe("Agent B: Paddock request failed (500)");

      const state = registry.get(workspaceStateAtom);
      expect(state.hasSyncingConnectedEnvironment).toBe(false);
      expect(state.hasLoadedShellSnapshot).toBe(true);
      expect(state.shellSnapshotError).toBe("Agent B: Paddock request failed (500)");
      expect(state.connectionError).toBe("Agent B: Paddock request failed (500)");
      expect(state.connectionState).toBe("connected");

      registry.set(listOf(AGENT_B), read([]));
      expect(registry.get(workspaceStateAtom).connectionError).toBeNull();
    });
  });

  it("does not claim there are no threads when one agent listed none and another failed", () => {
    withRegistry((registry) => {
      registry.set(listOf(AGENT_A), read([]));
      registry.set(listOf(AGENT_B), failed("timeout"));
      const failures = registry.get(failedAgentSessionListsAtom);
      expect(sessionListFailureInScope(failures, null, [])?.error).toBe("timeout");
      expect(sessionListFailureInScope(failures, AGENT_A, [])).toBeUndefined();
      const projectId = ProjectId.make("workspace");
      expect(
        sessionListFailureInScope(failures, null, [{ environmentId: AGENT_A, projectId }]),
      ).toBeUndefined();
      expect(
        sessionListFailureInScope(failures, null, [{ environmentId: AGENT_B, projectId }])?.error,
      ).toBe("timeout");
    });
  });

  it("reports the machines unreachable when every agent's list failed", () => {
    withRegistry((registry) => {
      registry.set(listOf(AGENT_A), failed("timeout"));
      registry.set(listOf(AGENT_B), failed("timeout"));
      expect(registry.get(agentSessionsListedAtom)).toBe(false);
      const state = registry.get(workspaceStateAtom);
      expect(state.hasLoadedShellSnapshot).toBe(false);
      expect(state.hasSyncingConnectedEnvironment).toBe(false);
      expect(state.connectionState).toBe("error");
      expect(state.connectionError).toBe("Agent A: timeout");
    });
  });

  it("reads a session's harness and model, and an agent's harnesses", () => {
    withRegistry((registry) => {
      registry.set(
        listOf(AGENT_A),
        read([
          session("ses_1", "codex", "gpt-5.4"),
          session("ses_2", "claude-code"),
          session("ses_3", "codex"),
        ]),
      );
      expect(registry.get(sessionHarnessAtom(AGENT_A, "ses_2"))).toBe("claude-code");
      expect(registry.get(sessionModelAtom(AGENT_A, "ses_1"))).toBe("gpt-5.4");
      expect(registry.get(sessionModelAtom(AGENT_A, "ses_2"))).toBeNull();
      expect(registry.get(sessionHarnessAtom(AGENT_A, "ses_9"))).toBeNull();
      expect(registry.get(agentHarnessesAtom(AGENT_A))).toBe("claude-code,codex");
      expect(registry.get(agentHarnessesAtom(AGENT_B))).toBe("");
    });
  });
});
