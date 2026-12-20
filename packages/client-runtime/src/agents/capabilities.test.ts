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
  type AgentCapabilities,
  agentServerConfig,
  createAgentCapabilities,
  createEnvironmentCapabilities,
} from "./capabilities.ts";
import type { AgentEntry } from "./directory.ts";

const AGENT = EnvironmentId.make("agt_1");
const T3 = EnvironmentId.make("t3-desktop");

describe("agent capabilities", () => {
  it("turns on only what Padcode implements for agents", () => {
    expect(AGENT_CAPABILITIES).toEqual({
      pullRequests: true,
      issues: true,
      freshContext: true,
      sideChats: false,
      fork: false,
      rollback: false,
      sessionRestart: false,
      threadSettlement: true,
      threadSnooze: true,
      threadPinning: true,
      threadActiveReorder: true,
      threadAutoSettleOptOut: true,
      threadTitleRegeneration: true,
      fileAttachments: true,
      questionAttachments: true,
      workspaceOrganization: true,
      issueThreadLinking: false,
      guestSharing: true,
      threadFind: true,
    });
  });

  it("builds the T3-shaped config T3 views gate on", () => {
    const config = agentServerConfig({
      agent: { environmentId: AGENT, displayName: "box" },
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
    expect(config.threadFind).toBe(true);
    expect(config.keybindings.length).toBeGreaterThan(0);
  });

  it("answers for listed agents only, and follows the server name", () => {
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
    registry.set(entry, { environmentId: AGENT, displayName: "box" } as AgentEntry);
    expect(registry.get(atoms.agentCapabilitiesAtom(AGENT))?.guestSharing).toBe(false);
    registry.set(entry, {
      environmentId: AGENT,
      displayName: "box",
      agent: { role: "member" },
    } as AgentEntry);
    expect(registry.get(atoms.agentCapabilitiesAtom(AGENT))?.guestSharing).toBe(false);
    registry.set(entry, {
      environmentId: AGENT,
      displayName: "box",
      agent: { role: "owner" },
    } as AgentEntry);
    expect(registry.get(atoms.agentCapabilitiesAtom(AGENT))?.guestSharing).toBe(true);
    const first = registry.get(atoms.agentServerConfigAtom(AGENT));
    expect(first?.environment.label).toBe("box");
    registry.set(entry, { environmentId: AGENT, displayName: "box" } as AgentEntry);
    expect(registry.get(atoms.agentServerConfigAtom(AGENT))).toBe(first);
    registry.set(entry, { environmentId: AGENT, displayName: "other" } as AgentEntry);
    expect(registry.get(atoms.agentServerConfigAtom(AGENT))?.environment.label).toBe("other");
  });

  it("answers a feature off until the environment is known as an agent or a T3 environment", () => {
    const capabilities = Atom.make<AgentCapabilities | null>(null);
    const catalog = Atom.make({ entries: new Map<EnvironmentId, unknown>() });
    const capabilityAtom = createEnvironmentCapabilities({
      agentCapabilitiesAtom: (id) => (id === AGENT ? capabilities : Atom.make(null)),
      t3CatalogAtom: catalog,
      label: "test",
    });
    const registry = AtomRegistry.make();
    expect(registry.get(capabilityAtom(AGENT, "threadPinning"))).toBe(false);
    expect(registry.get(capabilityAtom(T3, "issueThreadLinking"))).toBe(false);
    registry.set(capabilities, AGENT_CAPABILITIES);
    registry.set(catalog, { entries: new Map([[T3, {}]]) });
    expect(registry.get(capabilityAtom(AGENT, "threadPinning"))).toBe(true);
    expect(registry.get(capabilityAtom(AGENT, "issueThreadLinking"))).toBe(false);
    expect(registry.get(capabilityAtom(T3, "issueThreadLinking"))).toBe(true);
    expect(registry.get(capabilityAtom(T3, "sessionRestart"))).toBe(false);
    expect(registry.get(capabilityAtom(AGENT, "guestSharing"))).toBe(true);
    expect(registry.get(capabilityAtom(T3, "guestSharing"))).toBe(false);
  });

  it("carries the user's settings as every agent's settings", () => {
    const entry = Atom.make<AgentEntry | null>({
      environmentId: AGENT,
      displayName: "box",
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
      displayName: "box",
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
