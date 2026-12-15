import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ResolvedKeybindingsConfig,
  resolveEnvironmentMachineKind,
} from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { threadPullRequestLinkMode } from "../threadPullRequestCompatibility.ts";
import {
  AGENT_CAPABILITIES,
  AGENT_MAX_ATTACHMENT_BYTES,
  agentServerConfig,
  createAgentCapabilities,
} from "./capabilities.ts";
import type { AgentEntry } from "./directory.ts";

const AGENT = EnvironmentId.make("agt_1");

describe("agent capabilities", () => {
  it("turns on only what Padcode implements for agents", () => {
    expect(AGENT_CAPABILITIES).toMatchObject({
      pullRequests: true,
      issues: true,
      freshContext: true,
      sideChats: false,
      fork: false,
      rollback: false,
      sessionRestart: false,
      workspaceRepositories: false,
    });
  });

  it("builds the T3-shaped config T3 views gate on", () => {
    const config = agentServerConfig({
      agent: { environmentId: AGENT, machineLabel: "box" },
      providers: [],
      version: "1.2.3",
    });
    const capabilities = config.environment.capabilities;
    expect(config.environment.label).toBe("box");
    expect(config.environment.serverVersion).toBe("1.2.3");
    expect(resolveEnvironmentMachineKind(config)).toBe("cloud");
    expect(capabilities.pullRequests).toBe(true);
    expect(capabilities.sideChats).toBe(false);
    expect(capabilities.freshContext).toBe(true);
    expect(capabilities.attachmentUploads).toBe(false);
    expect(capabilities.threadAutoSettleOptOut).toBe(true);
    expect(capabilities.fileAttachments?.maxUploadBytes).toBe(AGENT_MAX_ATTACHMENT_BYTES);
    expect(threadPullRequestLinkMode(capabilities)).toBe("multiple");
    expect(config.keybindings.length).toBeGreaterThan(0);
  });

  it("answers for listed agents only, and follows the machine label", () => {
    const entry = Atom.make<AgentEntry | null>(null);
    const atoms = createAgentCapabilities({
      directory: { agentEntryAtom: () => entry },
      version: "1.0.0",
      settingsAtom: Atom.make(DEFAULT_SERVER_SETTINGS),
      label: "test",
    });
    const registry = AtomRegistry.make();
    expect(registry.get(atoms.agentServerConfigAtom(AGENT))).toBeNull();
    expect(registry.get(atoms.agentCapabilitiesAtom(AGENT))).toBeNull();
    registry.set(entry, { environmentId: AGENT, machineLabel: "box" } as AgentEntry);
    const first = registry.get(atoms.agentServerConfigAtom(AGENT));
    expect(first?.environment.label).toBe("box");
    registry.set(entry, { environmentId: AGENT, machineLabel: "box" } as AgentEntry);
    expect(registry.get(atoms.agentServerConfigAtom(AGENT))).toBe(first);
    registry.set(entry, { environmentId: AGENT, machineLabel: "other" } as AgentEntry);
    expect(registry.get(atoms.agentServerConfigAtom(AGENT))?.environment.label).toBe("other");
  });

  it("carries the user's settings as every agent's settings", () => {
    const entry = Atom.make<AgentEntry | null>({
      environmentId: AGENT,
      machineLabel: "box",
    } as AgentEntry);
    const settings = Atom.make(DEFAULT_SERVER_SETTINGS);
    const atoms = createAgentCapabilities({
      directory: { agentEntryAtom: () => entry },
      version: "1.0.0",
      settingsAtom: settings,
      label: "test",
    });
    const registry = AtomRegistry.make();
    expect(registry.get(atoms.agentServerConfigAtom(AGENT))?.settings).toBe(
      DEFAULT_SERVER_SETTINGS,
    );
    const before = registry.get(atoms.agentServerConfigAtom(AGENT));
    const changed = { ...DEFAULT_SERVER_SETTINGS, favorites: [] };
    registry.set(settings, changed);
    const after = registry.get(atoms.agentServerConfigAtom(AGENT));
    expect(after?.settings).toBe(changed);
    expect(after?.environment).toBe(before?.environment);
  });

  it("carries the user's keybindings as every agent's keybindings", () => {
    const entry = Atom.make<AgentEntry | null>({
      environmentId: AGENT,
      machineLabel: "box",
    } as AgentEntry);
    const keybindings = Atom.make<ResolvedKeybindingsConfig>([]);
    const atoms = createAgentCapabilities({
      directory: { agentEntryAtom: () => entry },
      version: "1.0.0",
      settingsAtom: Atom.make(DEFAULT_SERVER_SETTINGS),
      keybindingsAtom: keybindings,
      label: "test",
    });
    const registry = AtomRegistry.make();
    const before = registry.get(atoms.agentServerConfigAtom(AGENT));
    expect(before?.keybindings).toEqual([]);
    const changed: ResolvedKeybindingsConfig = [
      {
        command: "script.test.run",
        shortcut: {
          key: "t",
          metaKey: false,
          ctrlKey: false,
          shiftKey: true,
          altKey: false,
          modKey: true,
        },
      },
    ];
    registry.set(keybindings, changed);
    const after = registry.get(atoms.agentServerConfigAtom(AGENT));
    expect(after?.keybindings).toBe(changed);
    expect(after?.environment).toBe(before?.environment);
  });
});
