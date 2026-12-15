import { createPaddockPullRequestStatuses } from "@t3tools/client-runtime/state/paddock-pull-request-statuses";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import { fetchGitHubStatus, fetchPullRequestStatuses, toPadcodeApiError } from "../padcodeApi";
import { subscribePadcodeEvents } from "../padcodeEvents";

export const gitHubStatusAtom = Atom.make((get) => {
  get.addFinalizer(
    subscribePadcodeEvents({
      onEvent: (event) => {
        if (event.type === "github.changed") get.refreshSelf();
      },
    }),
  );
  return Effect.tryPromise({ try: fetchGitHubStatus, catch: toPadcodeApiError });
}).pipe(Atom.withLabel("padcode-api:github-status"));

export const pullRequestStatusesAtom = createPaddockPullRequestStatuses({
  fetchStatuses: fetchPullRequestStatuses,
  subscribe: (listener) =>
    subscribePadcodeEvents({
      onLoad: listener.onLoad,
      onEvent: (event) => {
        if (event.type === "github.pr.status") listener.onStatus(event.pullRequest);
        else if (event.type === "github.pr.removed") listener.onRemoved(event.sessionId, event.key);
      },
    }),
  label: "padcode-api:pull-request-statuses",
});
