import { createPaddockPullRequestAtoms } from "@t3tools/client-runtime/state/paddock-pull-requests";
import { EnvironmentQueryStore } from "@t3tools/client-runtime/state/query-persistence";
import type { AtomCommand } from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  PullRequestListInput,
  PullRequestRef,
  PullRequestStack,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { isAppActive } from "../lib/appState";
import { agentAccessAtom } from "./agentFiles";
import { agentSessionsAtom } from "./paddockSessions";
import { observePullRequestSummary } from "./pull-request-observations";
import { agentGitExec } from "./vcs";
import {
  EMPTY_PULL_REQUEST_STATS_CACHE,
  pullRequestListHead,
  withAnsweredPullRequestStats,
  withListedPullRequests,
  type PullRequestListPages,
  type PullRequestStatsCache,
} from "../features/pull-requests/pullRequestList";
import { sandboxActivity } from "./sandboxActivity";

export const pullRequestListPagesKey = (target: {
  readonly environmentId: EnvironmentId;
  readonly input: PullRequestListInput;
}) => JSON.stringify([target.environmentId, target.input]);

/** The pages loaded past each listing's head, keyed by {@link pullRequestListPagesKey}. */
export const pullRequestListPagesFamily = Atom.family((_key: string) =>
  Atom.make<PullRequestListPages | null>(null).pipe(Atom.setIdleTTL(5 * 60_000)),
);

/** Diff stats each environment has answered so far, so rows keep them when they scroll away. */
export const pullRequestListStatsFamily = Atom.family((_environmentId: string) =>
  Atom.make<PullRequestStatsCache>(EMPTY_PULL_REQUEST_STATS_CACHE).pipe(
    Atom.setIdleTTL(5 * 60_000),
  ),
);

export const filesViewedReadsKey = (target: {
  readonly environmentId: EnvironmentId;
  readonly input: PullRequestRef;
}) => JSON.stringify([target.environmentId, target.input]);

export const filesViewedReadsFamily = Atom.family((_key: string) =>
  Atom.make(0).pipe(Atom.setIdleTTL(5 * 60_000)),
);

const pullRequestReadKey = ({ projectId, host, repository, number }: PullRequestRef) =>
  JSON.stringify([projectId, host?.toLowerCase() ?? null, repository.toLowerCase(), number]);

const detailReadsFamily = Atom.family((_key: string) =>
  Atom.make(0).pipe(Atom.setIdleTTL(5 * 60_000)),
);

const detailReads = (target: {
  readonly environmentId: EnvironmentId;
  readonly input: PullRequestRef;
}) => detailReadsFamily(JSON.stringify([target.environmentId, pullRequestReadKey(target.input)]));

const paddockPullRequests = createPaddockPullRequestAtoms({
  exec: agentGitExec,
  sandbox: sandboxActivity,
  isActive: isAppActive,
  sessionsAtom: agentSessionsAtom,
  queryStore: connectionAtomRuntime.atom(Effect.service(EnvironmentQueryStore)),
  // A new head can change which files GitHub still counts as viewed, so the viewed-files read is
  // refreshed where the new head lands. The detail atom still holds the previous answer here.
  onDetail: (target, value, registry) => {
    observePullRequestSummary(registry, target.environmentId, value);
    const previous = AsyncResult.value(
      registry.get(paddockPullRequests.pullRequestEnvironment.detail(target)),
    );
    if (Option.isSome(previous) && previous.value.headSha !== value.headSha)
      registry.refresh(paddockPullRequests.pullRequestEnvironment.filesViewed(target));
    registry.update(detailReads(target), (reads) => reads + 1);
  },
  onFilesViewed: (target, _value, registry) =>
    registry.update(filesViewedReadsFamily(filesViewedReadsKey(target)), (reads) => reads + 1),
  onList: (target, value, registry) => {
    const statsAtom = pullRequestListStatsFamily(target.environmentId);
    const { cache, refresh } = withListedPullRequests(registry.get(statsAtom), value.entries);
    registry.set(statsAtom, cache);
    for (const input of refresh)
      registry.refresh(
        paddockPullRequests.pullRequestEnvironment.listStats({
          environmentId: target.environmentId,
          input,
        }),
      );
    if (target.input.cursors === undefined)
      registry.update(pullRequestListPagesFamily(pullRequestListPagesKey(target)), (previous) =>
        pullRequestListHead(previous, value),
      );
  },
  onListStats: (target, value, registry) =>
    registry.update(pullRequestListStatsFamily(target.environmentId), (previous) =>
      withAnsweredPullRequestStats(previous, target.input, value.stats),
    ),
});

const canOperateAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.map(agentAccessAtom(environmentId), (access) => access.canOperate),
);
const NOT_PERMITTED = Atom.make(false);

function permitted<W, A, E>(command: AtomCommand<W, A, E>) {
  return { ...command, permissionAtom: canOperateAtom };
}

const environment = paddockPullRequests.pullRequestEnvironment;

export const composerPullRequests = {
  ...environment,
  detailReadVersion: detailReads,
  runAction: permitted(environment.runAction),
  update: permitted(environment.update),
  comment: permitted(environment.comment),
  updateComment: permitted(environment.updateComment),
  submitReview: permitted(environment.submitReview),
  replyToThread: permitted(environment.replyToThread),
  requestReviewers: permitted(environment.requestReviewers),
  setLabels: permitted(environment.setLabels),
  setThreadResolution: permitted(environment.setThreadResolution),
  setReaction: permitted(environment.setReaction),
  setFilesViewed: permitted(environment.setFilesViewed),
  generateReviewGuide: {
    ...environment.generateReviewGuide,
    permissionAtom: (_environmentId: EnvironmentId) => NOT_PERMITTED,
  },
};

const noPullRequestStack = Atom.make(AsyncResult.success<PullRequestStack | null, never>(null));
const pullRequestStackAnswered = Atom.make(true);

export const pullRequestStackAtom = Object.assign(
  (_target: { readonly environmentId: EnvironmentId; readonly input: PullRequestRef }) =>
    noPullRequestStack,
  {
    answered: (_target: {
      readonly environmentId: EnvironmentId;
      readonly input: PullRequestRef;
    }) => pullRequestStackAnswered,
  },
);
