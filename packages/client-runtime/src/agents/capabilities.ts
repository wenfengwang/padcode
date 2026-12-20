import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ExecutionEnvironmentCapabilities,
  type ResolvedKeybindingsConfig,
  type ServerConfig,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { AGENT_WORKSPACE_PATH } from "../agentFiles.ts";
import { AGENT_AUTH } from "./access.ts";
import type { AgentDirectory, AgentEntry } from "./directory.ts";

/** Each attachment a message to an agent carries may be this large. */
export const AGENT_MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;

const NO_PATH = "none";

/**
 * Whether a Padcode feature is on for an agent. Padcode decides it, and only what Padcode 0.2
 * implements for agents is on; an entry point whose feature is off stays hidden.
 */
export interface AgentCapabilities {
  readonly pullRequests: boolean;
  readonly issues: boolean;
  readonly freshContext: boolean;
  readonly sideChats: boolean;
  readonly fork: boolean;
  readonly rollback: boolean;
  readonly sessionRestart: boolean;
  readonly threadSettlement: boolean;
  readonly threadSnooze: boolean;
  readonly threadPinning: boolean;
  readonly threadActiveReorder: boolean;
  readonly threadAutoSettleOptOut: boolean;
  readonly threadTitleRegeneration: boolean;
  readonly fileAttachments: boolean;
  readonly questionAttachments: boolean;
  readonly workspaceOrganization: boolean;
  readonly issueThreadLinking: boolean;
  /** A read-only guest link to a session, through the Padcode API's `/shares`. */
  readonly guestSharing: boolean;
  /** Find in thread: for an agent, over the timeline the view has read, paging back as it searches. */
  readonly threadFind: boolean;
}

export const AGENT_CAPABILITIES: AgentCapabilities = {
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
};

/**
 * What an environment of the T3 catalog answers: true leaves the feature to its own T3 gates,
 * false is a feature only an agent can have.
 */
const T3_ENVIRONMENT_CAPABILITIES: AgentCapabilities = {
  pullRequests: true,
  issues: true,
  freshContext: true,
  sideChats: true,
  fork: false,
  rollback: true,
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
  issueThreadLinking: true,
  guestSharing: false,
  threadFind: true,
};

function environmentCapabilities(
  capabilities: AgentCapabilities,
): ExecutionEnvironmentCapabilities {
  return {
    repositoryIdentity: false,
    pullRequests: capabilities.pullRequests,
    pullRequestChecks: capabilities.pullRequests,
    issues: capabilities.issues,
    freshContext: capabilities.freshContext,
    sideChats: capabilities.sideChats,
    threadSettlement: capabilities.threadSettlement,
    threadSnooze: capabilities.threadSnooze,
    threadPinning: capabilities.threadPinning,
    threadPinReorder: capabilities.threadPinning,
    threadActiveReorder: capabilities.threadActiveReorder,
    threadAutoSettleOptOut: capabilities.threadAutoSettleOptOut,
    threadTitleRegeneration: capabilities.threadTitleRegeneration,
    threadPullRequestLinking: capabilities.pullRequests,
    questionAttachments: capabilities.questionAttachments,
    projectOrganization: capabilities.workspaceOrganization,
    attachmentUploads: false,
    oneTimeSchedules: true,
    ...(capabilities.fileAttachments
      ? { fileAttachments: { maxUploadBytes: AGENT_MAX_ATTACHMENT_BYTES } }
      : {}),
  };
}

/**
 * An agent as the T3 environment config the T3 views read: its machine, its capabilities, and the
 * user's Padcode settings and keybindings in place of what T3 configured on its own server.
 */
export function agentServerConfig(input: {
  readonly agent: Pick<AgentEntry, "environmentId" | "displayName">;
  readonly providers: ReadonlyArray<ServerProvider>;
  /** Padcode serves every agent, so its version is the app's own. */
  readonly version: string;
  readonly capabilities?: AgentCapabilities;
  readonly settings?: ServerSettings;
  readonly keybindings?: ResolvedKeybindingsConfig;
}): ServerConfig {
  const { agent, capabilities = AGENT_CAPABILITIES } = input;
  return {
    environment: {
      environmentId: agent.environmentId,
      label: agent.displayName,
      platform: { os: "linux", arch: "x64", machine: "cloud" },
      serverVersion: input.version,
      capabilities: environmentCapabilities(capabilities),
    },
    auth: AGENT_AUTH,
    cwd: AGENT_WORKSPACE_PATH,
    keybindingsConfigPath: NO_PATH,
    keybindings: input.keybindings ?? DEFAULT_RESOLVED_KEYBINDINGS,
    issues: [],
    providers: [...input.providers],
    availableEditors: [],
    observability: {
      logsDirectoryPath: NO_PATH,
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings: input.settings ?? DEFAULT_SERVER_SETTINGS,
    threadFind: capabilities.threadFind,
  };
}

const MEMBER_CAPABILITIES: AgentCapabilities = { ...AGENT_CAPABILITIES, guestSharing: false };

/** Each listed agent's capabilities and T3-shaped config; null for an id that is not a listed agent. */
export function createAgentCapabilities<E>(input: {
  readonly directory: Pick<AgentDirectory<E>, "agentEntryAtom">;
  readonly version: string;
  /** The user's Padcode settings as T3 server settings: every agent's settings. */
  readonly settingsAtom: Atom.Atom<ServerSettings>;
  /** The user's keybindings, every agent's keybindings, on an app with a keyboard. */
  readonly keybindingsAtom?: Atom.Atom<ResolvedKeybindingsConfig>;
  readonly label: string;
}) {
  const agentCapabilitiesAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): AgentCapabilities | null => {
      const entry = get(input.directory.agentEntryAtom(environmentId));
      if (entry === null) return null;
      return entry.agent?.role === "owner" ? AGENT_CAPABILITIES : MEMBER_CAPABILITIES;
    }).pipe(Atom.withLabel(`${input.label}:capabilities:${environmentId}`)),
  );
  const agentServerConfigAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): ServerConfig | null => {
      const entry = get(input.directory.agentEntryAtom(environmentId));
      const capabilities = get(agentCapabilitiesAtom(environmentId));
      if (entry === null || capabilities === null) return null;
      const settings = get(input.settingsAtom);
      const keybindings =
        input.keybindingsAtom === undefined
          ? DEFAULT_RESOLVED_KEYBINDINGS
          : get(input.keybindingsAtom);
      const previous = Option.getOrNull(get.self<ServerConfig | null>());
      if (
        previous === null ||
        previous.environment.environmentId !== entry.environmentId ||
        previous.environment.label !== entry.displayName
      ) {
        return agentServerConfig({
          agent: entry,
          providers: [],
          version: input.version,
          capabilities,
          settings,
          keybindings,
        });
      }
      return previous.settings === settings && previous.keybindings === keybindings
        ? previous
        : { ...previous, settings, keybindings };
    }).pipe(Atom.withLabel(`${input.label}:server-config:${environmentId}`)),
  );
  return { agentCapabilitiesAtom, agentServerConfigAtom };
}

/**
 * Whether a feature is on for an environment: a listed agent's capability, what an environment of
 * the T3 catalog leaves to its own gates, and off for an id that is neither yet.
 */
export function createEnvironmentCapabilities(input: {
  readonly agentCapabilitiesAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<AgentCapabilities | null>;
  readonly t3CatalogAtom: Atom.Atom<{ readonly entries: ReadonlyMap<EnvironmentId, unknown> }>;
  readonly label: string;
}) {
  const capabilityFamily = Atom.family((key: string) => {
    const [environmentId, capability] = key.split("\n") as [EnvironmentId, keyof AgentCapabilities];
    return Atom.make((get): boolean => {
      const capabilities = get(input.agentCapabilitiesAtom(environmentId));
      if (capabilities !== null) return capabilities[capability];
      return (
        get(input.t3CatalogAtom).entries.has(environmentId) &&
        T3_ENVIRONMENT_CAPABILITIES[capability]
      );
    }).pipe(Atom.withLabel(`${input.label}:${environmentId}:${capability}`));
  });
  return (environmentId: EnvironmentId, capability: keyof AgentCapabilities) =>
    capabilityFamily(`${environmentId}\n${capability}`);
}
