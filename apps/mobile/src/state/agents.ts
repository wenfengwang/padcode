import { createAgentAccess } from "@t3tools/client-runtime/agents/access";
import {
  type AgentCapabilities,
  createAgentCapabilities,
} from "@t3tools/client-runtime/agents/capabilities";
import { createAgentDirectory } from "@t3tools/client-runtime/agents/directory";
import {
  agentSessionProvider,
  createAgentModelCatalog,
  EMPTY_AGENT_MODEL_CATALOG,
} from "@t3tools/client-runtime/agents/models";
import { useAtomValue } from "@effect/atom-react";
import type { Harness } from "@paddockai/client";
import { useLive } from "@paddockai/react";
import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import Constants from "expo-constants";
import { AsyncResult, Atom } from "effect/reactivity";
import { useMemo } from "react";

import { m } from "../i18n/messages";
import {
  fetchAgentConfig,
  fetchAgents,
  fetchModelProviders,
  fetchPaddockToken,
  toPadcodeApiError,
} from "../padcodeApi";
import { appAtomRegistry } from "./atom-registry";
import { padcodeAuthAtom, padcodeUserIdAtom } from "./padcodeAuthState";
import { readPaddockClient } from "./paddockClient";
import { sandboxActivity } from "./sandboxActivity";
import { userServerSettingsAtom } from "./userSettings";

const signedInUserAtom = Atom.make((get): string | null | undefined =>
  get(padcodeAuthAtom).status === "loading" ? undefined : get(padcodeUserIdAtom),
).pipe(Atom.withLabel("mobile-agent-directory-user"));

export const {
  agentDirectoryAtom,
  agentEntryAtom,
  agentListAtom,
  agentEnvironmentIdsAtom,
  isAgentAtom,
  agentConnectionPhaseAtom,
  refreshAgentDirectory,
} = createAgentDirectory({
  fetchAgents,
  toError: toPadcodeApiError,
  sandbox: sandboxActivity,
  userIdAtom: signedInUserAtom,
  label: "mobile-agent-directory",
});

const agentDirectory = {
  agentDirectoryAtom,
  agentListAtom,
  agentEntryAtom,
  refreshAgentDirectory,
};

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
  client: readPaddockClient,
  fetchAgentConfig,
  fetchModelProviders,
  toConfigError: toPadcodeApiError,
  resolve: m,
  label: "mobile-agent-models",
});

/**
 * The agent's config for a session's composer and pickers: one provider, the session's harness in
 * the agent's catalog, with what the session runs now on top. Null until the agent is listed.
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
    providers: [
      agentSessionProvider(
        known,
        { harness: input.harness, live, sessionModel: input.sessionModel },
        m,
      ),
    ],
  };
}

export const fetchAgentToken = agentAccess.tokenCallback({
  registry: appAtomRegistry,
  fetchToken: fetchPaddockToken,
  isNotFound: (cause) => toPadcodeApiError(cause).status === 404,
});

export function refreshAgents(): void {
  refreshAgentDirectory(appAtomRegistry);
}

const NO_CAPABILITIES = Atom.make<AgentCapabilities | null>(null);

export function useAgentCapability(
  environmentId: EnvironmentId | null,
  capability: keyof AgentCapabilities,
): boolean {
  return useAtomValue(
    environmentId === null ? NO_CAPABILITIES : agentCapabilitiesAtom(environmentId),
    (capabilities) => capabilities === null || capabilities[capability],
  );
}

export function readAgentCapability(
  environmentId: EnvironmentId,
  capability: keyof AgentCapabilities,
): boolean {
  const capabilities = appAtomRegistry.get(agentCapabilitiesAtom(environmentId));
  return capabilities === null || capabilities[capability];
}

export function useEnvironmentsWithAgentCapability(
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
  capability: keyof AgentCapabilities,
): ReadonlySet<EnvironmentId> {
  const capable = useMemo(
    () =>
      Atom.make((get) => {
        const ids = new Set<EnvironmentId>();
        for (const { environmentId } of environments) {
          if (get(agentCapabilitiesAtom(environmentId))?.[capability] !== false) {
            ids.add(environmentId);
          }
        }
        return ids;
      }),
    [environments, capability],
  );
  return useAtomValue(capable);
}
