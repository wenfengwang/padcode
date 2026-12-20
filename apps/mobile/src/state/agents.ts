import { agentTokenRefusal, createAgentAccess } from "@t3tools/client-runtime/agents/access";
import { createAgentCapabilities } from "@t3tools/client-runtime/agents/capabilities";
import { createAgentCommands } from "@t3tools/client-runtime/agents/commands";
import { createAgentDirectory } from "@t3tools/client-runtime/agents/directory";
import {
  agentSessionProviders,
  createAgentModelCatalog,
  EMPTY_AGENT_MODEL_CATALOG,
} from "@t3tools/client-runtime/agents/models";
import { useAtomValue } from "@effect/atom-react";
import type { Harness } from "@paddockai/client";
import { useLive } from "@paddockai/react";
import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import Constants from "expo-constants";
import { AsyncResult, Atom } from "effect/reactivity";

import { m } from "../i18n/messages";
import {
  createAgent,
  deleteAgent,
  fetchAgentConfig,
  fetchModelProviders,
  fetchPaddockToken,
  renameAgent,
  toPadcodeApiError,
  upgradeAgent,
} from "../padcodeApi";
import { appAtomRegistry } from "./atom-registry";
import { padcodeAuthAtom, padcodeUserIdAtom } from "./padcodeAuthState";
import { subscribePadcodeEvents } from "../padcodeEvents";
import { whenPaddockClient } from "./paddockClient";
import { sandboxActivity } from "./sandboxActivity";
import { userServerSettingsAtom } from "./userSettings";

const signedInUserAtom = Atom.make((get): string | null | undefined =>
  get(padcodeAuthAtom).status === "loading" ? undefined : get(padcodeUserIdAtom),
).pipe(Atom.withLabel("mobile-agent-directory-user"));

export const {
  agentDirectoryAtom,
  agentScopeAtom,
  scopeFor,
  subscribeServerEvents: subscribe,
  suspendAgent,
  agentUnavailableAtom,
  agentEntryAtom,
  agentListAtom,
  agentEnvironmentIdsAtom,
  isAgentAtom,
  agentSandboxStatusAtom,
  agentConnectionPhaseAtom,
  refreshAgentDirectory,
} = createAgentDirectory({
  toError: toPadcodeApiError,
  sandbox: sandboxActivity,
  subscribe: subscribePadcodeEvents,
  userIdAtom: signedInUserAtom,
  label: "mobile-agent-directory",
});

const agentDirectory = {
  agentDirectoryAtom,
  scopeFor,
  suspendAgent,
  agentScopeAtom,
  agentUnavailableAtom,
  agentListAtom,
  agentEntryAtom,
  refreshAgentDirectory,
};

export const agentCommands = createAgentCommands({
  resolve: m,
  api: { createAgent, renameAgent, deleteAgent, upgradeAgent },
  toError: toPadcodeApiError,
  isGone: (error) => error.status === 404,
  directory: agentDirectory,
});

const agentAccess = createAgentAccess({
  directory: agentDirectory,
  label: "mobile-agent-access",
  resolve: m,
});
export const { agentAccessAtom, agentSessionStateAtom } = agentAccess;

/** The app's version, which every agent's T3-shaped config carries: Padcode serves the agents. */
export const appVersion = Constants.expoConfig?.version ?? "0.0.0";

export const { agentCapabilitiesAtom, agentServerConfigAtom } = createAgentCapabilities({
  directory: agentDirectory,
  version: appVersion,
  settingsAtom: userServerSettingsAtom,
  label: "mobile-agent-capabilities",
});

export const {
  agentModelCatalogAtom,
  agentSessionCatalogAtom,
  agentProvidersAtom,
  reloadAgentModels,
  refreshAgentModels,
} = createAgentModelCatalog({
  client: whenPaddockClient,
  agentScopeAtom,
  userIdAtom: padcodeUserIdAtom,
  fetchAgentConfig,
  fetchModelProviders,
  toConfigError: toPadcodeApiError,
  resolve: m,
  label: "mobile-agent-models",
});

/**
 * The agent's config for a session's composer and pickers: the agent's harnesses, with what the
 * session runs now on top of its own. Null until the agent is listed.
 */
export function useAgentSessionServerConfig(input: {
  readonly environmentId: EnvironmentId;
  readonly harness: Harness;
  readonly sessionId: string;
  readonly sessionModel: string | null;
}): ServerConfig | null {
  const config = useAtomValue(agentServerConfigAtom(input.environmentId));
  const catalog = useAtomValue(
    agentSessionCatalogAtom(config === null ? null : input.environmentId, input.harness),
  );
  const live = useLive(input.sessionId)?.facts ?? null;
  if (config === null) return null;
  const known = AsyncResult.isSuccess(catalog) ? catalog.value : EMPTY_AGENT_MODEL_CATALOG;
  return {
    ...config,
    providers: agentSessionProviders(
      known,
      { harness: input.harness, live, sessionModel: input.sessionModel },
      m,
    ),
  };
}

export const subscribeServerEvents = subscribe.bind(null, appAtomRegistry);
export const agentScopeFor = scopeFor.bind(null, appAtomRegistry);

export const fetchAgentToken = agentAccess.tokenCallback({
  registry: appAtomRegistry,
  fetchToken: fetchPaddockToken,
  refusal: (cause) => {
    const { status, code } = toPadcodeApiError(cause);
    return agentTokenRefusal(status, code);
  },
});

export function refreshAgents(): void {
  refreshAgentDirectory(appAtomRegistry);
}
