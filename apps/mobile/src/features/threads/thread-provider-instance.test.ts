import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ServerConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { Atom, AtomRegistry } from "effect/reactivity";

import { computeThreadMoveAvailability, createThreadMovePlanner } from "./threadOrder";
import { makeThreadShellFixture } from "../../test-fixtures";
import {
  AGENT_CAPABILITIES,
  type AgentCapabilities,
} from "@t3tools/client-runtime/agents/capabilities";
import { createThreadListEnvironmentsAtom } from "../../state/thread-list-environments";

import { resolveThreadProviderInstance } from "./thread-provider-instance";

function makeConfig(
  providers: ReadonlyArray<{
    readonly instanceId: string;
    readonly driver: string;
    readonly iconDriverKind?: string;
    readonly displayName?: string;
    readonly accentColor?: string;
  }>,
): ServerConfig {
  return {
    providers: providers.map((provider) => ({ enabled: true, ...provider })),
    environment: { capabilities: {}, platform: { machine: "laptop" } },
    settings: {},
  } as unknown as ServerConfig;
}

function makeThread(environmentId: EnvironmentId, instanceId: string): EnvironmentThreadShell {
  return {
    environmentId,
    id: ThreadId.make("thread-1"),
    projectId: ProjectId.make("project-1"),
    title: "Thread",
    modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    latestRun: null,
    createdAt: "2026-06-01T00:00:00.000Z",
    updatedAt: "2026-06-01T00:00:00.000Z",
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    runtime: null,
    latestUserMessageAt: null,
    hasPendingApprovals: false,
    hasPendingUserInput: false,
    hasActionableProposedPlan: false,
  } as unknown as EnvironmentThreadShell;
}

describe("resolveThreadProviderInstance", () => {
  it("resolves two environments with the same default instance id independently", () => {
    const environmentA = EnvironmentId.make("environment-a");
    const environmentB = EnvironmentId.make("environment-b");
    const serverConfigs = new Map<EnvironmentId, ServerConfig>([
      [
        environmentA,
        makeConfig([{ instanceId: "codex", driver: "codex", accentColor: "#ff8800" }]),
      ],
      [environmentB, makeConfig([{ instanceId: "codex", driver: "codex" }])],
    ]);

    const threadA = makeThread(environmentA, "codex");
    const threadB = makeThread(environmentB, "codex");

    expect(
      resolveThreadProviderInstance(serverConfigs.get(environmentA)?.providers, threadA)
        ?.accentColor,
    ).toBe("#ff8800");
    expect(
      resolveThreadProviderInstance(serverConfigs.get(environmentB)?.providers, threadB)
        ?.accentColor,
    ).toBeUndefined();
  });

  it("uses the current runtime owner after a provider handoff", () => {
    const environmentId = EnvironmentId.make("environment-a");
    const serverConfigs = new Map<EnvironmentId, ServerConfig>([
      [
        environmentId,
        makeConfig([
          { instanceId: "claudeAgent", driver: "claudeAgent" },
          { instanceId: "codex", driver: "codex", displayName: "Codex" },
          { instanceId: "codex_work", driver: "codex", displayName: "Codex" },
        ]),
      ],
    ]);
    const thread = {
      ...makeThread(environmentId, "claudeAgent"),
      runtime: {
        status: "running" as const,
        activeRunId: null,
        providerInstanceId: ProviderInstanceId.make("codex_work"),
        providerName: "Codex",
        lastError: null,
        updatedAt: "2026-06-01T00:01:00.000Z",
      },
    };

    expect(
      resolveThreadProviderInstance(serverConfigs.get(environmentId)?.providers, thread),
    ).toMatchObject({
      iconDriverKind: "codex",
      displayName: "Codex Work",
      showBadge: true,
    });
  });

  it("draws a Paddock instance with its harness icon and no badge beside other harnesses", () => {
    const environmentId = EnvironmentId.make("environment-a");
    const providers = makeConfig([
      {
        instanceId: "paddock-claude",
        driver: "paddock",
        iconDriverKind: "claudeAgent",
        displayName: "Paddock Claude",
      },
      { instanceId: "paddock-codex", driver: "paddock", iconDriverKind: "codex" },
      { instanceId: "paddock-pi", driver: "paddock", iconDriverKind: "pi" },
    ]).providers;

    expect(
      resolveThreadProviderInstance(providers, makeThread(environmentId, "paddock-claude")),
    ).toMatchObject({
      iconDriverKind: "claudeAgent",
      displayName: "Paddock Claude",
      showBadge: false,
    });
    expect(
      resolveThreadProviderInstance(providers, makeThread(environmentId, "paddock-pi"))
        ?.iconDriverKind,
    ).toBe("pi");
  });
});

describe("createThreadListEnvironmentsAtom", () => {
  it("offers the Paddock thread actions on every agent, with the user's snooze presets", () => {
    const agentId = EnvironmentId.make("agt_a");
    const otherId = EnvironmentId.make("agt_b");
    const agents = Atom.make<ReadonlySet<EnvironmentId>>(new Set([agentId]));
    const presets = Atom.make<ServerConfig["settings"]["snoozePresets"]>([
      { kind: "after", minutes: 60 },
    ]);
    const harnesses = new Map([[agentId, Atom.make("claude-code,codex")]]);
    const noHarnesses = Atom.make("");
    const capabilities = Atom.make<AgentCapabilities | null>(AGENT_CAPABILITIES);
    const environments = createThreadListEnvironmentsAtom(
      agents,
      (environmentId) => harnesses.get(environmentId) ?? noHarnesses,
      (_environmentId, capability) =>
        Atom.map(capabilities, (current) => current?.[capability] === true),
      presets,
    );
    const registry = AtomRegistry.make();
    registry.mount(environments);
    try {
      const current = registry.get(environments);
      for (const ids of [
        current.settlementEnvironmentIds,
        current.snoozeEnvironmentIds,
        current.pinningEnvironmentIds,
        current.pinReorderEnvironmentIds,
        current.activeReorderEnvironmentIds,
        current.autoSettleOptOutEnvironmentIds,
      ]) {
        expect(ids.has(agentId)).toBe(true);
      }
      registry.set(capabilities, { ...AGENT_CAPABILITIES, threadAutoSettleOptOut: false });
      expect(registry.get(environments).autoSettleOptOutEnvironmentIds.has(agentId)).toBe(false);
      registry.set(capabilities, AGENT_CAPABILITIES);
      expect(current.titleRegenerationEnvironmentIds.has(agentId)).toBe(true);
      expect(current.snoozePresetsByEnvironmentId.get(agentId)).toEqual([
        { kind: "after", minutes: 60 },
      ]);
      expect(current.machineByEnvironmentId.get(agentId)).toBe("cloud");
      const providers = current.providersByEnvironmentId.get(agentId);
      expect(providers?.map((provider) => provider.instanceId)).toEqual(["claude-code", "codex"]);
      expect(
        resolveThreadProviderInstance(providers, makeThread(agentId, "codex"))?.iconDriverKind,
      ).toBe("codex");

      const ordered = [agentId, otherId].map((environmentId, index) =>
        makeThreadShellFixture({ environmentId, id: ThreadId.make(`thread-${index}`) }),
      );
      const input = {
        ordered,
        section: "active" as const,
        reorderableEnvironmentIds: current.activeReorderEnvironmentIds,
      };
      expect(createThreadMovePlanner(input)(`${agentId}:thread-0`, "down")?.length).toBe(1);
      expect(computeThreadMoveAvailability(input).get(`${otherId}:thread-1`)).toEqual({
        canMoveUp: false,
        canMoveDown: false,
      });

      registry.set(agents, new Set([agentId, otherId]));
      const next = registry.get(environments);
      expect(next.pinningEnvironmentIds.has(otherId)).toBe(true);
      expect(next.providersByEnvironmentId.get(otherId)).toEqual([]);
      expect(next.providersByEnvironmentId.get(agentId)).toBe(providers);
    } finally {
      registry.dispose();
    }
  });
});
