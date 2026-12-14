import { useAtomValue } from "@effect/atom-react";
import type { ConfigLayers, Harness, LiveFacts, Model } from "@paddockai/client";
import type {
  EnvironmentId,
  ModelSelection,
  ServerProvider,
  ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";

import { m } from "../i18n/messages";
import { PADCODE_HARNESS, paddockProvider } from "@t3tools/client-runtime/paddock-session-config";
import { toPaddockSessionError } from "@t3tools/client-runtime/paddock-thread-commands";
import { agentConfigAtom, agentEnvironmentsAtom } from "./agents";
import { readPaddockClient } from "./paddockClient";

interface HarnessModels {
  readonly models: ReadonlyArray<Model>;
  readonly checkedAt: string;
}

const harnessModelsAtom = Atom.family((key: string) => {
  const [agentId, harness] = JSON.parse(key) as [string, Harness];
  return Atom.make(
    Effect.tryPromise({
      try: () => readPaddockClient().agent(agentId).models({ harness }).all(),
      catch: toPaddockSessionError,
    }).pipe(
      Effect.map((models): HarnessModels => ({ models, checkedAt: new Date().toISOString() })),
    ),
  ).pipe(Atom.setIdleTTL(5 * 60_000), Atom.withLabel(`paddock-models:${agentId}:${harness}`));
});

const NO_AGENT_CONFIG = Atom.make(AsyncResult.initial<ConfigLayers, never>()).pipe(
  Atom.withLabel("paddock-models:no-agent-config"),
);

/**
 * The composer's providers for a thread or draft on `agentId`: that agent's models for the
 * harness. Without the session's model (a draft), the agent config's model is the default.
 */
export function usePaddockComposerProviders(
  agentId: EnvironmentId,
  harness: Harness,
  live: LiveFacts | null,
  sessionModel: string | null,
): { readonly providers: ReadonlyArray<ServerProvider>; readonly known: boolean } {
  const result = useAtomValue(harnessModelsAtom(JSON.stringify([agentId, harness])));
  const configAtom: Atom.Atom<AsyncResult.AsyncResult<ConfigLayers, unknown>> =
    sessionModel === null ? agentConfigAtom(agentId) : NO_AGENT_CONFIG;
  const agentConfig = useAtomValue(configAtom);
  if (!AsyncResult.isSuccess(result)) {
    return { providers: [], known: AsyncResult.isFailure(result) };
  }
  if (sessionModel === null && AsyncResult.isInitial(agentConfig)) {
    return { providers: [], known: false };
  }
  return {
    providers: [
      paddockProvider(
        {
          harness,
          models: result.value.models,
          live,
          sessionModel,
          defaultModel: AsyncResult.isSuccess(agentConfig) ? agentConfig.value.merged.model : null,
          checkedAt: result.value.checkedAt,
        },
        m,
      ),
    ],
    known: true,
  };
}

const agentModelsAtom = Atom.family((agentId: string) =>
  Atom.make(
    Effect.tryPromise({
      try: () => readPaddockClient().agent(agentId).models().all(),
      catch: toPaddockSessionError,
    }).pipe(
      Effect.map((models): HarnessModels => ({ models, checkedAt: new Date().toISOString() })),
    ),
  ).pipe(Atom.setIdleTTL(5 * 60_000), Atom.withLabel(`paddock-models:${agentId}`)),
);

/**
 * Every harness the agent's model catalog lists, the template's first, as providers: each with its
 * models, the template harness with the agent config's model as its default.
 */
export function useAgentHarnessProviders(agentId: EnvironmentId): {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly known: boolean;
} {
  const result = useAtomValue(agentModelsAtom(agentId));
  const agentConfig = useAtomValue(agentConfigAtom(agentId));
  if (!AsyncResult.isSuccess(result)) {
    return { providers: [], known: AsyncResult.isFailure(result) };
  }
  const { models, checkedAt } = result.value;
  const defaultModel = AsyncResult.isSuccess(agentConfig) ? agentConfig.value.merged.model : null;
  const harnesses = [...new Set([PADCODE_HARNESS, ...models.map((model) => model.harness)])];
  return {
    providers: harnesses.map((harness) =>
      paddockProvider(
        {
          harness,
          models,
          live: null,
          defaultModel: harness === PADCODE_HARNESS ? defaultModel : null,
          checkedAt,
        },
        m,
      ),
    ),
    known: true,
  };
}

/**
 * The providers a new thread picks its model from, for settings that are not about one agent: the
 * first agent's template-harness models. The catalog is the project's, so any agent lists them.
 */
const newThreadProvidersAtom = Atom.make((get): ReadonlyArray<ServerProvider> => {
  const agents = get(agentEnvironmentsAtom);
  const agentId = AsyncResult.isSuccess(agents) ? agents.value[0]?.environmentId : undefined;
  if (agentId === undefined) return [];
  const models = get(harnessModelsAtom(JSON.stringify([agentId, PADCODE_HARNESS])));
  if (!AsyncResult.isSuccess(models)) return [];
  const agentConfig = get(agentConfigAtom(agentId));
  return [
    paddockProvider(
      {
        harness: PADCODE_HARNESS,
        models: models.value.models,
        live: null,
        defaultModel: AsyncResult.isSuccess(agentConfig) ? agentConfig.value.merged.model : null,
        checkedAt: models.value.checkedAt,
      },
      m,
    ),
  ];
}).pipe(Atom.withLabel("paddock-models:new-thread"));

export function useNewThreadProviders(): ReadonlyArray<ServerProvider> {
  return useAtomValue(newThreadProvidersAtom);
}

/**
 * The user's default model as a new thread's model: only while its harness lists it. A model the
 * catalog dropped gives none, so the session runs on the agent config's model, the picker's default.
 */
export function newThreadModelSelection(
  providers: ReadonlyArray<ServerProvider>,
  selection: ModelSelection | null,
): ModelSelection | null {
  if (selection === null) return null;
  const provider = providers.find((candidate) => candidate.instanceId === selection.instanceId);
  return provider?.models.some((model) => model.slug === selection.model) ? selection : null;
}

/** The settings with each harness the catalog lists as a configured instance, so none reads as off. */
export function withHarnessInstances<S extends Pick<ServerSettings, "providerInstances">>(
  settings: S,
  providers: ReadonlyArray<ServerProvider>,
): S {
  return {
    ...settings,
    providerInstances: {
      ...settings.providerInstances,
      ...Object.fromEntries(
        providers.map((provider) => [provider.instanceId, { driver: provider.driver }]),
      ),
    },
  };
}
