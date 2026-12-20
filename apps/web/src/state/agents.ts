import { useAtomValue } from "@effect/atom-react";
import { agentTokenRefusal, createAgentAccess } from "@t3tools/client-runtime/agents/access";
import { createAgentCapabilities } from "@t3tools/client-runtime/agents/capabilities";
import { createAgentCommands } from "@t3tools/client-runtime/agents/commands";
import { createAgentDirectory } from "@t3tools/client-runtime/agents/directory";
import {
  agentSessionProviders,
  createAgentModelCatalog,
} from "@t3tools/client-runtime/agents/models";
import type { Harness, LiveFacts } from "@paddockai/client";
import type { AgentSandboxStatus } from "@t3tools/client-runtime/state/paddock-sandbox";
import {
  type AtomCommand,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import {
  createAgent,
  deleteAgent,
  fetchAgentConfig,
  fetchAgentSecrets,
  fetchPaddockToken,
  fetchModelProviders,
  fetchPadcodeTemplate,
  type PadcodeApiError,
  renameAgent,
  toPadcodeApiError,
  upgradeAgent,
} from "../padcodeApi";
import { APP_VERSION } from "../branding";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { padcodeUserIdAtom } from "./padcodeAuth";
import { subscribePadcodeEvents } from "../padcodeEvents";
import { whenPaddockClient } from "./paddockClient";
import { userKeybindingsAtom, userServerSettingsAtom } from "./userSettings";
import { sandboxActivity } from "./sandboxActivity";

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
  userIdAtom: padcodeUserIdAtom,
  label: "web-agent-directory",
});

/** Each listed agent's sandbox status, by agent. */
export const agentSandboxStatusesAtom = Atom.make((get) => {
  const statuses = new Map<EnvironmentId, AgentSandboxStatus>();
  for (const environmentId of get(agentListAtom).entries.keys()) {
    const status = get(agentSandboxStatusAtom(environmentId));
    if (status !== null) statuses.set(environmentId, status);
  }
  return statuses;
}).pipe(Atom.withLabel("web-agent-sandbox-statuses"));

export const agentCommands = createAgentCommands({
  resolve: m,
  api: { createAgent, renameAgent, deleteAgent, upgradeAgent },
  toError: toPadcodeApiError,
  isGone: (error) => error.status === 404,
  directory: { agentEntryAtom, refreshAgentDirectory },
});

/** Runs an agent command for a view that reports its failure itself: a failure is thrown. */
export async function runAgentCommand<W, A>(
  registry: AtomRegistry.AtomRegistry,
  command: AtomCommand<W, A, PadcodeApiError>,
  input: W,
): Promise<A> {
  const result = await runAtomCommand(registry, command, input, { reportFailure: false });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  return result.value;
}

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

const agentAccess = createAgentAccess({
  directory: agentDirectory,
  label: "web-agent-access",
  resolve: m,
});
export const { agentAccessAtom, agentSessionStateAtom } = agentAccess;

export const { agentCapabilitiesAtom, agentServerConfigAtom } = createAgentCapabilities({
  directory: agentDirectory,
  version: APP_VERSION,
  settingsAtom: userServerSettingsAtom,
  keybindingsAtom: userKeybindingsAtom,
  label: "web-agent-capabilities",
});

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

/**
 * The providers a thread or draft on the agent picks its model from: the agent's harnesses, with
 * what the session runs now on top of its own. `known` once its own harness is read.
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
    ? { providers: agentSessionProviders(catalog.value, session, m), known: true }
    : { providers: [], known: false };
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
  client: whenPaddockClient,
  agentScopeAtom,
  userIdAtom: padcodeUserIdAtom,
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
