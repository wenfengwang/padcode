import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import type { PaddockPullRequestStatus } from "../paddockSessions.ts";

export interface PullRequestStatusListener<S> {
  readonly onLoad: () => void;
  readonly onStatus: (status: S) => void;
  readonly onRemoved: (sessionId: string) => void;
}

/**
 * The Padcode API's tracked state of each session's linked pull request, by session id: read on
 * each (re)connection of the app's events stream, then kept current by its pushes.
 */
export function createPaddockPullRequestStatuses<S extends PaddockPullRequestStatus>(input: {
  readonly fetchStatuses: () => Promise<ReadonlyArray<S>>;
  readonly subscribe: (listener: PullRequestStatusListener<S>) => () => void;
  readonly label: string;
}): Atom.Atom<ReadonlyMap<string, S>> {
  const none: ReadonlyMap<string, S> = new Map();
  return Atom.make((get): ReadonlyMap<string, S> => {
    let loads = 0;
    const current = () => Option.getOrElse(get.self<ReadonlyMap<string, S>>(), () => none);
    get.addFinalizer(
      input.subscribe({
        onLoad: () => {
          const load = ++loads;
          void input.fetchStatuses().then(
            (statuses) => {
              if (load === loads)
                get.setSelf(new Map(statuses.map((status) => [status.sessionId, status])));
            },
            () => undefined,
          );
        },
        onStatus: (status) => get.setSelf(new Map(current()).set(status.sessionId, status)),
        onRemoved: (sessionId) => {
          if (!current().has(sessionId)) return;
          const next = new Map(current());
          next.delete(sessionId);
          get.setSelf(next);
        },
      }),
    );
    return none;
  }).pipe(Atom.withLabel(input.label));
}
