import { useAtomValue } from "@effect/atom-react";
import type { ConfigLayers, Harness, LiveFacts, Model } from "@paddockai/client";
import type { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";

import { m } from "../i18n/messages";
import { paddockProvider } from "@t3tools/client-runtime/paddock-session-config";
import { toPaddockSessionError } from "@t3tools/client-runtime/paddock-thread-commands";
import { agentConfigAtom } from "./agents";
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
