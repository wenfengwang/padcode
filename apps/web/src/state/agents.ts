import { useAtomValue } from "@effect/atom-react";
import { createAgentAccess } from "@t3tools/client-runtime/agents/access";
import {
  type AgentCapabilities,
  createAgentCapabilities,
} from "@t3tools/client-runtime/agents/capabilities";
import { createAgentDirectory } from "@t3tools/client-runtime/agents/directory";
import {
  agentSessionProvider,
  createAgentModelCatalog,
} from "@t3tools/client-runtime/agents/models";
import type { Harness, LiveFacts } from "@paddockai/client";
import type { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import {
  fetchAgentConfig,
  fetchAgents,
  fetchAgentSecrets,
  fetchPaddockToken,
  fetchModelProviders,
  fetchPadcodeTemplate,
  toPadcodeApiError,
} from "../padcodeApi";
import { APP_VERSION } from "../branding";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readPaddockClient } from "./paddockClient";
import { environmentAtomList, environmentIdsKey } from "./environmentAtomList";
import { userServerSettingsAtom } from "./userSettings";
import { sandboxActivity } from "./sandboxActivity";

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
  label: "web-agent-directory",
});

const agentDirectory = {
  agentDirectoryAtom,
  agentListAtom,
  agentEntryAtom,
  refreshAgentDirectory,
};

const agentAccess = createAgentAccess({
  directory: agentDirectory,
  label: "web-agent-access",
  resolve: m,
});
export const { agentAccessAtom, agentSessionStateAtom } = agentAccess;

const NO_CAPABILITIES = Atom.make<AgentCapabilities | null>(null);

export const { agentCapabilitiesAtom, agentServerConfigAtom } = createAgentCapabilities({
  directory: agentDirectory,
  version: APP_VERSION,
  settingsAtom: userServerSettingsAtom,
  label: "web-agent-capabilities",
});

export const fetchAgentToken = agentAccess.tokenCallback({
  registry: appAtomRegistry,
  fetchToken: fetchPaddockToken,
  isNotFound: (cause) => toPadcodeApiError(cause).status === 404,
});

/**
 * The provider a thread or draft on the agent picks its model from: its harness in the agent's
 * catalog, with what the session runs now on top. `known` once the catalog is read.
 */
export function useAgentSessionProviders(
  agentId: EnvironmentId,
  session: {
    readonly harness: Harness;
    readonly live: LiveFacts | null;
    readonly sessionModel: string | null;
  },
): { readonly providers: ReadonlyArray<ServerProvider>; readonly known: boolean } {
  const isAgent = useAtomValue(isAgentAtom(agentId));
  const catalog = useAtomValue(agentSessionCatalogAtom(isAgent ? agentId : null, session.harness));
  return AsyncResult.isSuccess(catalog)
    ? { providers: [agentSessionProvider(catalog.value, session, m)], known: true }
    : { providers: [], known: false };
}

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

const agentCapabilitiesListAtom = environmentAtomList(
  "web-agent-capabilities-list",
  agentCapabilitiesAtom,
);

export function useEnvironmentsWithAgentCapability(
  environments: ReadonlyArray<{ readonly environmentId: EnvironmentId }>,
  capability: keyof AgentCapabilities,
): ReadonlySet<EnvironmentId> {
  const ids = environments.map(({ environmentId }) => environmentId);
  const capabilities = useAtomValue(agentCapabilitiesListAtom(environmentIdsKey(ids)));
  return new Set(ids.filter((_, index) => capabilities[index]?.[capability] !== false));
}

export const padcodeTemplateAtom = Atom.make(
  Effect.tryPromise({ try: fetchPadcodeTemplate, catch: toPadcodeApiError }),
).pipe(Atom.withLabel("padcode-api:template"));

export const {
  modelProvidersAtom,
  agentConfigAtom,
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
  label: "web-agent-models",
});

export const agentSecretsAtom = Atom.family((agentId: string) =>
  Atom.make(
    Effect.tryPromise({ try: () => fetchAgentSecrets(agentId), catch: toPadcodeApiError }),
  ).pipe(Atom.withLabel(`padcode-api:agent-secrets:${agentId}`)),
);
