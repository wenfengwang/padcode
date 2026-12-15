import { pullRequestMetadataKey } from "@t3tools/padcode-api/contract/github";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import type { PaddockPullRequestStatus } from "../paddockSessions.ts";

export interface PullRequestStatusListener<S> {
  readonly onLoad: () => void;
  readonly onStatus: (status: S) => void;
  readonly onRemoved: (sessionId: string, url: string) => void;
}

/**
 * The Padcode API's tracked state of each pull request the sessions link, by session id: read on
 * each (re)connection of the app's events stream, then kept current by its pushes.
 */
export function createPaddockPullRequestStatuses<S extends PaddockPullRequestStatus>(input: {
  readonly fetchStatuses: () => Promise<ReadonlyArray<S>>;
  readonly subscribe: (listener: PullRequestStatusListener<S>) => () => void;
  readonly label: string;
}): Atom.Atom<ReadonlyMap<string, ReadonlyArray<S>>> {
  const none: ReadonlyMap<string, ReadonlyArray<S>> = new Map();
  const others = (statuses: ReadonlyArray<S>, url: string) => {
    const key = pullRequestMetadataKey(url);
    return statuses.filter((status) => pullRequestMetadataKey(status.url) !== key);
  };
  return Atom.make((get): ReadonlyMap<string, ReadonlyArray<S>> => {
    let loads = 0;
    const current = () =>
      Option.getOrElse(get.self<ReadonlyMap<string, ReadonlyArray<S>>>(), () => none);
    get.addFinalizer(
      input.subscribe({
        onLoad: () => {
          const load = ++loads;
          void input.fetchStatuses().then(
            (statuses) => {
              if (load !== loads) return;
              const next = new Map<string, ReadonlyArray<S>>();
              for (const status of statuses) {
                next.set(status.sessionId, [...(next.get(status.sessionId) ?? []), status]);
              }
              get.setSelf(next);
            },
            () => undefined,
          );
        },
        onStatus: (status) => {
          const statuses = current().get(status.sessionId) ?? [];
          get.setSelf(
            new Map(current()).set(status.sessionId, [...others(statuses, status.url), status]),
          );
        },
        onRemoved: (sessionId, url) => {
          const statuses = current().get(sessionId);
          if (statuses === undefined) return;
          const kept = others(statuses, url);
          if (kept.length === statuses.length) return;
          const next = new Map(current());
          if (kept.length === 0) next.delete(sessionId);
          else next.set(sessionId, kept);
          get.setSelf(next);
        },
      }),
    );
    return none;
  }).pipe(Atom.withLabel(input.label));
}
