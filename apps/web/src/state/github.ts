import type { PullRequestStatus } from "@t3tools/padcode-api/contract/github";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";

import { fetchGitHubStatus, fetchPullRequestStatuses, toPadcodeApiError } from "../padcodeApi";
import { subscribePadcodeEvents } from "../padcodeEvents";

export const gitHubStatusAtom = Atom.make(
  Effect.tryPromise({ try: fetchGitHubStatus, catch: toPadcodeApiError }),
).pipe(Atom.withLabel("padcode-api:github-status"));

const NO_STATUSES: ReadonlyMap<string, PullRequestStatus> = new Map();

/** The Padcode API's tracked state of each session's linked pull request, by session id. */
export const pullRequestStatusesAtom = Atom.make((get): ReadonlyMap<string, PullRequestStatus> => {
  let loads = 0;
  const current = () =>
    Option.getOrElse(get.self<ReadonlyMap<string, PullRequestStatus>>(), () => NO_STATUSES);
  const unsubscribe = subscribePadcodeEvents({
    onLoad: () => {
      const load = ++loads;
      void fetchPullRequestStatuses().then(
        (statuses) => {
          if (load === loads)
            get.setSelf(new Map(statuses.map((status) => [status.sessionId, status])));
        },
        () => undefined,
      );
    },
    onEvent: (event) => {
      if (event.type === "github.pr.status") {
        get.setSelf(new Map(current()).set(event.pullRequest.sessionId, event.pullRequest));
      } else if (event.type === "github.pr.removed") {
        if (!current().has(event.sessionId)) return;
        const next = new Map(current());
        next.delete(event.sessionId);
        get.setSelf(next);
      }
    },
  });
  get.addFinalizer(unsubscribe);
  return NO_STATUSES;
}).pipe(Atom.withLabel("padcode-api:pull-request-statuses"));
