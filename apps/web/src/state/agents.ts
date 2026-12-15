import { useAtomValue } from "@effect/atom-react";
import { createAgentAccess } from "@t3tools/client-runtime/agents/access";
import {
  type AgentCapabilities,
  createAgentCapabilities,
} from "@t3tools/client-runtime/agents/capabilities";
import { createAgentDirectory } from "@t3tools/client-runtime/agents/directory";
import {
  type AgentModelCatalog,
  agentSessionProvider,
  createAgentModelCatalog,
} from "@t3tools/client-runtime/agents/models";
import type { PaddockSessionError } from "@t3tools/client-runtime/paddock-thread-commands";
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

const NO_SESSION_CATALOG = Atom.make(
  AsyncResult.initial<AgentModelCatalog, PaddockSessionError>(),
).pipe(Atom.withLabel("web-agent-models:no-session-catalog"));

/**
 * The provider a thread or draft on the agent picks its model from: its harness in the agent's
 * catalog, with what the session runs now on top. `known` once the catalog is read or failed.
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
  const catalog = useAtomValue(
    isAgent ? agentSessionCatalogAtom(agentId, session.harness) : NO_SESSION_CATALOG,
  );
  if (AsyncResult.isSuccess(catalog)) {
    return { providers: [agentSessionProvider(catalog.value, session, m)], known: true };
  }
  return { providers: [], known: AsyncResult.isFailure(catalog) };
}

/** Whether a Padcode feature is on for the agent; off for anything that is not an agent. */
export function useAgentCapability(
  environmentId: EnvironmentId | null,
  capability: keyof AgentCapabilities,
): boolean {
  return useAtomValue(
    environmentId === null ? NO_CAPABILITIES : agentCapabilitiesAtom(environmentId),
    (capabilities) => capabilities?.[capability] === true,
  );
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
