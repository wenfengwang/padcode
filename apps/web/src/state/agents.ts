import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { createAgentAccess } from "@t3tools/client-runtime/agents/access";
import {
  type AgentCapabilities,
  createAgentCapabilities,
} from "@t3tools/client-runtime/agents/capabilities";
import { createAgentDirectory } from "@t3tools/client-runtime/agents/directory";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";
import { useContext } from "react";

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
import { sandboxActivity } from "./sandboxActivity";

export const {
  agentDirectoryAtom,
  agentEntryAtom,
  agentListAtom,
  agentEnvironmentIdsAtom,
  agentConnectionPhaseAtom,
  refreshAgentDirectory,
} = createAgentDirectory({
  fetchAgents,
  toError: toPadcodeApiError,
  sandbox: sandboxActivity,
  label: "web-agent-directory",
});

const agentDirectory = { agentDirectoryAtom, agentListAtom, agentEntryAtom };

export const {
  agentAccessAtom,
  agentSessionStateAtom,
  recordToken: recordAgentToken,
} = createAgentAccess({ directory: agentDirectory, label: "web-agent-access", resolve: m });

const NO_CAPABILITIES = Atom.make<AgentCapabilities | null>(null);

export const { agentCapabilitiesAtom, agentServerConfigAtom } = createAgentCapabilities({
  directory: agentDirectory,
  version: APP_VERSION,
  label: "web-agent-capabilities",
});

/** The Paddock client's token callback: it records each agent token's grants, and an agent token refused as not found reads the agents again. */
export const fetchAgentToken: typeof fetchPaddockToken = (scope) =>
  fetchPaddockToken(scope).then(
    (token) => {
      recordAgentToken(appAtomRegistry, scope, token);
      return token;
    },
    (cause: unknown) => {
      if ("agentIds" in scope && toPadcodeApiError(cause).status === 404) refreshAgents();
      throw cause;
    },
  );

export function refreshAgents(): void {
  refreshAgentDirectory(appAtomRegistry);
}

/** Reads the agents again through the registry the calling view renders from. */
export function useRefreshAgents(): () => void {
  const registry = useContext(RegistryContext);
  return () => refreshAgentDirectory(registry);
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

export function useIsAgentEnvironment(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    agentEnvironmentIdsAtom,
    (ids) => environmentId !== null && ids.has(environmentId),
  );
}

export const padcodeTemplateAtom = Atom.make(
  Effect.tryPromise({ try: fetchPadcodeTemplate, catch: toPadcodeApiError }),
).pipe(Atom.withLabel("padcode-api:template"));

export const agentConfigAtom = Atom.family((agentId: string) =>
  Atom.make(
    Effect.tryPromise({ try: () => fetchAgentConfig(agentId), catch: toPadcodeApiError }),
  ).pipe(Atom.withLabel(`padcode-api:agent-config:${agentId}`)),
);

export const agentSecretsAtom = Atom.family((agentId: string) =>
  Atom.make(
    Effect.tryPromise({ try: () => fetchAgentSecrets(agentId), catch: toPadcodeApiError }),
  ).pipe(Atom.withLabel(`padcode-api:agent-secrets:${agentId}`)),
);

export const modelProvidersAtom = Atom.make(
  Effect.tryPromise({ try: fetchModelProviders, catch: toPadcodeApiError }),
).pipe(Atom.withLabel("padcode-api:model-providers"));
