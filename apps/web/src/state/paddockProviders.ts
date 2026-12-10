import { useAtomValue } from "@effect/atom-react";
import type { LiveFacts, Model } from "@paddockai/client";
import { usePaddock } from "@paddockai/react";
import type { ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { Atom } from "effect/reactivity";
import { create } from "zustand";

import { m } from "../i18n/messages";
import { fetchModels, toPadcodeApiError } from "../padcodeApi";
import { paddockProvider } from "@t3tools/client-runtime/paddock-session-config";

interface HarnessModels {
  readonly models: ReadonlyArray<Model>;
  readonly checkedAt: string;
}

const harnessModelsAtom = Atom.family((harness: string) =>
  Atom.make(
    Effect.tryPromise({ try: () => fetchModels(harness), catch: toPadcodeApiError }).pipe(
      Effect.map((models): HarnessModels => ({ models, checkedAt: new Date().toISOString() })),
    ),
  ).pipe(Atom.setIdleTTL(5 * 60_000), Atom.withLabel(`paddock-models:${harness}`)),
);

interface LiveFactsStore {
  /** A session's last read live facts; null while its sandbox sleeps. */
  readonly bySession: Readonly<Record<string, LiveFacts | null>>;
}

const useLiveFactsStore = create<LiveFactsStore>(() => ({ bySession: {} }));
const liveReads = new Set<string>();

export function usePaddockLive(sessionId: string | null): {
  readonly live: LiveFacts | null;
  readonly refresh: () => void;
} {
  const client = usePaddock();
  const live = useLiveFactsStore((store) =>
    sessionId === null ? null : (store.bySession[sessionId] ?? null),
  );
  const refresh = () => {
    if (sessionId === null || liveReads.has(sessionId)) return;
    liveReads.add(sessionId);
    void client
      .session(sessionId)
      .live()
      .then(
        (facts) =>
          useLiveFactsStore.setState((store) => ({
            bySession: { ...store.bySession, [sessionId]: facts },
          })),
        () => undefined,
      )
      .finally(() => liveReads.delete(sessionId));
  };
  return { live, refresh };
}

export function usePaddockComposerProviders(
  harness: string,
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
