import { useAtomValue } from "@effect/atom-react";
import type { Harness, LiveFacts, Model } from "@paddockai/client";
import type { ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";

import { m } from "../i18n/messages";
import { paddockProvider } from "@t3tools/client-runtime/paddock-session-config";
import { toPaddockSessionError } from "@t3tools/client-runtime/paddock-thread-commands";
import { readPaddockClient } from "./paddockClient";
import { agentEnvironmentIdsAtom } from "./paddockSessions";

interface HarnessModels {
  readonly models: ReadonlyArray<Model>;
  readonly checkedAt: string;
}

/** A harness's models: every agent of the user's project reads the project's catalog, so the first one's. */
const harnessModelsAtom = Atom.family((harness: Harness) =>
  Atom.make((get) => {
    const [agentId] = get(agentEnvironmentIdsAtom);
    return agentId === undefined
      ? Effect.succeed<HarnessModels>({ models: [], checkedAt: new Date(0).toISOString() })
      : Effect.tryPromise({
          try: () => readPaddockClient().agent(agentId).models({ harness }).all(),
          catch: toPaddockSessionError,
        }).pipe(
          Effect.map((models): HarnessModels => ({ models, checkedAt: new Date().toISOString() })),
        );
  }).pipe(Atom.setIdleTTL(5 * 60_000), Atom.withLabel(`paddock-models:${harness}`)),
);

export function usePaddockComposerProviders(
  harness: Harness,
  live: LiveFacts | null,
): { readonly providers: ReadonlyArray<ServerProvider>; readonly known: boolean } {
  const result = useAtomValue(harnessModelsAtom(harness));
  if (!AsyncResult.isSuccess(result)) {
    return { providers: [], known: AsyncResult.isFailure(result) };
  }
  return {
    providers: [
      paddockProvider(
        {
          harness,
          models: result.value.models,
          live,
          checkedAt: result.value.checkedAt,
        },
        m,
      ),
    ],
    known: true,
  };
}
