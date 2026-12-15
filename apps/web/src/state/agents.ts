import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { Agent } from "@paddockai/client";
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

/** The Paddock client's token callback: an agent token refused as not found reads the agents again. */
export const fetchAgentToken: typeof fetchPaddockToken = (scope) =>
  fetchPaddockToken(scope).catch((cause: unknown) => {
    if ("agentIds" in scope && toPadcodeApiError(cause).status === 404) refreshAgents();
    throw cause;
  });

export function refreshAgents(): void {
  refreshAgentDirectory(appAtomRegistry);
}

/** Reads the agents again through the registry the calling view renders from. */
export function useRefreshAgents(): () => void {
  const registry = useContext(RegistryContext);
  return () => refreshAgentDirectory(registry);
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
