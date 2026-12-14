// @effect-diagnostics globalTimers:off globalDate:off - Polls and gh reads run in atoms, outside an Effect runtime.
import type { Session } from "@paddockai/client";
import {
  ProjectId,
  PullRequestListResult,
  PullRequestOperationError,
  ThreadId,
  type EnvironmentId,
  type PullRequestActionInput,
  type PullRequestChangeBreakdown,
  type PullRequestChecks,
  type PullRequestDetail,
  type PullRequestDiffInput,
  type PullRequestFilesViewedResult,
  type PullRequestFilterOptions,
  type PullRequestFilterOptionsInput,
  type PullRequestInvalidateInput,
  type PullRequestLinkedThreadsResult,
  type PullRequestListInput,
  type PullRequestListStatsInput,
  type PullRequestListStatsResult,
  type PullRequestMergeMethod,
  type PullRequestRef,
  type PullRequestReviewGuideResult,
  type PullRequestSummary,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { AGENT_WORKSPACE_PATH, agentFolderPath } from "../agentFiles.ts";
import type { GitExec } from "../paddockGit.ts";
import { paddockArchivedAt } from "../paddockSessions.ts";
import {
  commentOnPullRequest,
  listPullRequests,
  type PullRequestError,
  pullRequestSummaryOf,
  pullRequestUrlMatches,
  readPullRequestActivity,
  readPullRequestChecks,
  readPullRequestDetail,
  readPullRequestDiff,
  readPullRequestDiffFileContents,
  readPullRequestFilesViewed,
  readPullRequestLabelCandidates,
  readPullRequestPreview,
  readPullRequestReviewerCandidates,
  readPullRequestStats,
  readPullRequestThreadComments,
  replyToPullRequestThread,
  requestPullRequestReviewers,
  runPullRequestAction,
  setPullRequestFilesViewed,
  setPullRequestLabels,
  setPullRequestReaction,
  setPullRequestThreadResolution,
  submitPullRequestReview,
  toPullRequestError,
  updatePullRequest,
  updatePullRequestComment,
} from "../paddockPullRequests.ts";
import { backgroundRead, type PaddockSandboxActivity } from "./paddockSandbox.ts";
import { persistPullRequestStats } from "./pullRequestStatsPersistence.ts";
import { EnvironmentQueryStore, type QueryPersistence } from "./queryPersistence.ts";
import { type AtomCommand, createAtomCommandScheduler, revalidateOnMount } from "./runtime.ts";

export interface PullRequestQueryTarget<Input> {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}

/** A pull request reference with only the fields that name it, so equal references share keys. */
export function pullRequestReferenceInput({
  projectId,
  host,
  repository,
  number,
}: PullRequestRef): PullRequestRef {
  return { projectId, ...(host === undefined ? {} : { host }), repository, number };
}

type Answer<Input, A> = (
  target: PullRequestQueryTarget<Input>,
  value: A,
  registry: AtomRegistry.AtomRegistry,
) => void;

export interface PaddockPullRequestOptions {
  /** Runs `gh` in the agent's sandbox. */
  readonly exec: (environmentId: EnvironmentId) => GitExec;
  /** Reads run only while the sandbox is awake; commands and an explicit refresh are user actions. */
  readonly sandbox: PaddockSandboxActivity;
  /** Polls run only while this holds (the window is visible, the app is in the foreground). */
  readonly isActive: () => boolean;
  /** The agent's sessions; a session links a pull request through `metadata.prUrl`. */
  readonly sessionsAtom: (environmentId: EnvironmentId) => Atom.Atom<ReadonlyArray<Session> | null>;
  /** The app's offline query store: cached answers show at once and the live read replaces them. */
  readonly queryStore: Atom.Atom<
    AsyncResult.AsyncResult<typeof EnvironmentQueryStore.Service, Error>
  >;
  readonly onList?: Answer<PullRequestListInput, PullRequestListResult>;
  readonly onListStats?: Answer<PullRequestListStatsInput, PullRequestListStatsResult>;
  readonly onDetail?: Answer<PullRequestRef, PullRequestDetail>;
  readonly onChecks?: Answer<PullRequestRef, PullRequestChecks>;
  readonly onFilesViewed?: Answer<PullRequestRef, PullRequestFilesViewedResult>;
}

/**
 * Pull requests of an agent's repositories, read and changed with `gh` in its sandbox, in the
 * shapes of the T3 pull request atoms.
 */
export function createPaddockPullRequestAtoms(options: PaddockPullRequestOptions) {
  const DETAIL_POLL_MS = 60_000;

  const revisionAtom = Atom.family((_key: string) => Atom.make(0).pipe(Atom.keepAlive));

  const environmentRevision = (environmentId: EnvironmentId) =>
    revisionAtom(JSON.stringify(["environment", environmentId]));
  const listRevision = (environmentId: EnvironmentId) =>
    revisionAtom(JSON.stringify(["list", environmentId]));
  const pullRequestKey = (environmentId: EnvironmentId, reference: PullRequestRef) =>
    JSON.stringify([
      environmentId,
      reference.host?.toLowerCase() ?? null,
      reference.repository.toLowerCase(),
      reference.number,
    ]);
  const pullRequestRevision = (environmentId: EnvironmentId, reference: PullRequestRef) =>
    revisionAtom(JSON.stringify(["pull-request", pullRequestKey(environmentId, reference)]));

  function bump(registry: AtomRegistry.AtomRegistry, atom: Atom.Writable<number>): void {
    registry.update(atom, (revision) => revision + 1);
  }

  function invalidatePullRequest(
    registry: AtomRegistry.AtomRegistry,
    environmentId: EnvironmentId,
    reference: PullRequestRef,
  ): void {
    bump(registry, pullRequestRevision(environmentId, reference));
    bump(registry, listRevision(environmentId));
  }

  function ghEffect<A>(
    operation: string,
    environmentId: EnvironmentId,
    run: (exec: GitExec, cwd: string) => Promise<A>,
  ): Effect.Effect<A, PullRequestError> {
    return Effect.tryPromise({
      try: () => run(options.exec(environmentId), AGENT_WORKSPACE_PATH),
      catch: (cause) => toPullRequestError(operation, cause),
    });
  }

  function listInput(input: PullRequestListInput): PullRequestListInput {
    const { state, involvement, filters, projectId, projectIds, host, limit, cursors, query } =
      input;
    return {
      state,
      ...(involvement === undefined ? {} : { involvement }),
      ...(filters === undefined ? {} : { filters }),
      ...(projectId === undefined ? {} : { projectId }),
      ...(projectIds === undefined ? {} : { projectIds }),
      ...(host === undefined ? {} : { host }),
      ...(limit === undefined ? {} : { limit }),
      ...(cursors === undefined ? {} : { cursors }),
      ...(query === undefined ? {} : { query }),
    };
  }

  type DiffTargetInput = PullRequestDiffInput & { readonly cacheHeadSha?: string };

  function diffInput(input: DiffTargetInput): DiffTargetInput {
    const { cursor, commit, path, cacheHeadSha } = input;
    return {
      ...pullRequestReferenceInput(input),
      ...(cursor === undefined ? {} : { cursor }),
      ...(commit === undefined ? {} : { commit }),
      ...(path === undefined ? {} : { path }),
      ...(cacheHeadSha === undefined ? {} : { cacheHeadSha }),
    };
  }

  type Revision = (environmentId: EnvironmentId, input: never) => Atom.Atom<number>;

  const byPullRequest: Revision = (environmentId, input: PullRequestRef) =>
    pullRequestRevision(environmentId, input);
  const byList: Revision = (environmentId) => listRevision(environmentId);

  function ghQuery<Input, A>(query: {
    readonly label: string;
    readonly normalize: (input: Input) => Input;
    readonly revision: Revision;
    readonly pollMs?: number;
    readonly read: (
      exec: GitExec,
      cwd: string,
      input: Input,
      environmentId: EnvironmentId,
    ) => Promise<A>;
    readonly onAnswer?: Answer<Input, A> | undefined;
    readonly persistence?: QueryPersistence<A>;
  }) {
    const family = Atom.family((key: string) => {
      const [environmentId, input] = JSON.parse(key) as [EnvironmentId, Input];
      return Atom.make((get) => {
        get(environmentRevision(environmentId));
        get(query.revision(environmentId, input as never));
        const pollMs = query.pollMs;
        if (pollMs !== undefined) {
          const poll = setInterval(() => {
            if (options.isActive()) get.refreshSelf();
          }, pollMs);
          get.addFinalizer(() => clearInterval(poll));
        }
        const persistence = query.persistence;
        const withStore = <B>(
          use: (store: typeof EnvironmentQueryStore.Service) => Effect.Effect<B>,
          orElse: B,
        ) =>
          get.resultOnce(options.queryStore).pipe(
            Effect.flatMap(use),
            Effect.orElseSucceed(() => orElse),
          );
        const live = () =>
          backgroundRead(
            options.sandbox,
            get,
            environmentId,
            `paddock-pull-requests:${query.label}:${key}`,
            ghEffect(query.label, environmentId, (exec, cwd) =>
              query.read(exec, cwd, input, environmentId),
            ).pipe(
              Effect.tap((value) =>
                Effect.sync(() => query.onAnswer?.({ environmentId, input }, value, get.registry)),
              ),
              Effect.tap((value) =>
                persistence === undefined
                  ? Effect.void
                  : withStore(
                      (store) =>
                        persistence
                          .save(environmentId, key, value)
                          .pipe(Effect.provideService(EnvironmentQueryStore, store)),
                      undefined,
                    ),
              ),
            ),
          );
        if (persistence === undefined || Option.isSome(get.self())) return live();
        return withStore(
          (store) =>
            persistence
              .load(environmentId, key)
              .pipe(Effect.provideService(EnvironmentQueryStore, store)),
          Option.none<A>(),
        ).pipe(
          Effect.tap((cached) =>
            Effect.sync(() => {
              if (Option.isSome(cached))
                get.setSelf(AsyncResult.success(cached.value, { waiting: true }));
            }),
          ),
          Effect.flatMap(live),
        );
      }).pipe(
        Atom.setIdleTTL(5 * 60_000),
        Atom.withLabel(`paddock-pull-requests:${query.label}:${key}`),
      );
    });
    return (target: PullRequestQueryTarget<Input>) =>
      family(JSON.stringify([target.environmentId, query.normalize(target.input)]));
  }

  function constantQuery<A>(label: string, value: A) {
    const atom = Atom.make(AsyncResult.success<A, PullRequestError>(value)).pipe(
      Atom.withLabel(`paddock-pull-requests:${label}`),
    );
    return (_target: PullRequestQueryTarget<unknown>) => atom;
  }

  const scheduler = createAtomCommandScheduler();

  function ghCommand<Input extends PullRequestRef, A>(
    label: string,
    run: (exec: GitExec, cwd: string, input: Input) => Promise<A>,
    mode: { readonly write: boolean },
  ): AtomCommand<PullRequestQueryTarget<Input>, A, PullRequestError> {
    return {
      label: `paddock-pull-requests:${label}`,
      run: (registry, target) => {
        options.sandbox.userAction(target.environmentId);
        const effect = ghEffect(label, target.environmentId, (exec, cwd) =>
          run(exec, cwd, target.input),
        );
        return mode.write
          ? scheduler.schedule(
              registry,
              {
                mode: "serial",
                key: () => pullRequestKey(target.environmentId, target.input),
              },
              target,
              effect.pipe(
                Effect.ensuring(
                  Effect.sync(() =>
                    invalidatePullRequest(registry, target.environmentId, target.input),
                  ),
                ),
              ),
            )
          : effect;
      },
    };
  }

  const NO_REVIEW_GUIDE: PullRequestReviewGuideResult = {
    guide: null,
    run: null,
    currentHeadSha: null,
  };

  const NO_FILTER_OPTIONS: PullRequestFilterOptions = {
    labels: [],
    authors: [],
    references: [],
    truncated: false,
  };

  function linkedThreadsOf(
    sessions: ReadonlyArray<Session> | null,
    reference: PullRequestRef,
  ): AsyncResult.AsyncResult<PullRequestLinkedThreadsResult, PullRequestError> {
    if (sessions === null) return AsyncResult.initial(true);
    const threads = sessions.flatMap((session): PullRequestLinkedThreadsResult["threads"] => {
      const { prUrl, title, archived } = session.metadata;
      if (session.deleted || typeof prUrl !== "string" || !pullRequestUrlMatches(prUrl, reference))
        return [];
      return [
        {
          id: ThreadId.make(session.id),
          projectId: ProjectId.make(agentFolderPath(session.cwd)),
          title: typeof title === "string" ? title : "",
          archivedAt: paddockArchivedAt(archived, session.summary.lastActivityAt),
        },
      ];
    });
    return AsyncResult.success({ threads });
  }

  const linkedThreadsFamily = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as [EnvironmentId, PullRequestRef];
    return Atom.make((get) =>
      linkedThreadsOf(get(options.sessionsAtom(environmentId)), input),
    ).pipe(Atom.withLabel(`paddock-pull-requests:linked-threads:${key}`));
  });

  const linkedThreads = (target: PullRequestQueryTarget<PullRequestRef>) =>
    linkedThreadsFamily(
      JSON.stringify([target.environmentId, pullRequestReferenceInput(target.input)]),
    );

  const refreshesFamily = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      AsyncResult.success<number, PullRequestError>(
        get(environmentRevision(environmentId)) + get(listRevision(environmentId)),
      ),
    ),
  );

  const detailQuery = ghQuery<PullRequestRef, PullRequestDetail>({
    label: "detail",
    normalize: pullRequestReferenceInput,
    revision: byPullRequest,
    pollMs: DETAIL_POLL_MS,
    read: readPullRequestDetail,
    onAnswer: options.onDetail,
  });

  const freshDetail = Atom.family(
    (source: Atom.Atom<AsyncResult.AsyncResult<PullRequestDetail, PullRequestError>>) =>
      source.pipe(revalidateOnMount(0)),
  );

  const detail = (target: PullRequestQueryTarget<PullRequestRef>) =>
    target.input.allowStale === false ? freshDetail(detailQuery(target)) : detailQuery(target);

  const previewQuery = ghQuery({
    label: "preview",
    normalize: pullRequestReferenceInput,
    revision: byPullRequest,
    read: (exec, cwd, input: PullRequestRef) =>
      readPullRequestPreview(exec, cwd, input, Date.now()),
  });

  const reviewerCandidatesQuery = ghQuery({
    label: "reviewer-candidates",
    normalize: (input: PullRequestRef & { readonly query?: string }) => ({
      ...pullRequestReferenceInput(input),
      ...(input.query === undefined ? {} : { query: input.query }),
    }),
    revision: byPullRequest,
    read: readPullRequestReviewerCandidates,
  });

  function firstAllowedMergeMethod(detail: PullRequestDetail): PullRequestMergeMethod {
    const { mergeCapabilities } = detail;
    return mergeCapabilities.merge
      ? "merge"
      : mergeCapabilities.squash
        ? "squash"
        : mergeCapabilities.rebase
          ? "rebase"
          : "merge";
  }

  const pullRequestEnvironment = {
    refreshes: (target: PullRequestQueryTarget<Readonly<Record<string, never>>>) =>
      refreshesFamily(target.environmentId),
    linkedThreads,
    linkedThreadsUncached: linkedThreads,
    list: ghQuery<PullRequestListInput, PullRequestListResult>({
      label: "list",
      normalize: listInput,
      revision: byList,
      read: (exec, _cwd, input) => {
        const folder = agentFolderPath(input.projectId);
        return listPullRequests(exec, folder, ProjectId.make(folder), input);
      },
      onAnswer: options.onList,
    }),
    listStats: ghQuery({
      label: "list-stats",
      normalize: (input: PullRequestListStatsInput) => ({
        refs: input.refs.map(pullRequestReferenceInput),
      }),
      revision: byList,
      read: (exec, cwd, input: PullRequestListStatsInput) =>
        readPullRequestStats(exec, cwd, input.refs),
      onAnswer: options.onListStats,
      persistence: persistPullRequestStats(),
    }),
    filterOptions: constantQuery("filter-options", NO_FILTER_OPTIONS) as (
      target: PullRequestQueryTarget<PullRequestFilterOptionsInput>,
    ) => Atom.Atom<AsyncResult.AsyncResult<PullRequestFilterOptions, PullRequestError>>,
    detail,
    preview: previewQuery,
    previewCard: previewQuery,
    checks: ghQuery({
      label: "checks",
      normalize: pullRequestReferenceInput,
      revision: byPullRequest,
      read: (exec, cwd, input: PullRequestRef) =>
        readPullRequestChecks(exec, cwd, input, Date.now()),
      onAnswer: options.onChecks,
    }),
    activity: ghQuery({
      label: "activity",
      normalize: pullRequestReferenceInput,
      revision: byPullRequest,
      read: readPullRequestActivity,
    }),
    diff: ghQuery({
      label: "diff",
      normalize: diffInput,
      revision: byPullRequest,
      read: (exec, cwd, { cacheHeadSha: _cacheHeadSha, ...input }: DiffTargetInput) =>
        readPullRequestDiff(exec, cwd, input),
    }),
    filesViewed: ghQuery({
      label: "files-viewed",
      normalize: pullRequestReferenceInput,
      revision: byPullRequest,
      read: readPullRequestFilesViewed,
      onAnswer: options.onFilesViewed,
    }),
    changeBreakdown: constantQuery<PullRequestChangeBreakdown>("change-breakdown", null) as (
      target: PullRequestQueryTarget<PullRequestRef>,
    ) => Atom.Atom<AsyncResult.AsyncResult<PullRequestChangeBreakdown, PullRequestError>>,
    labelCandidates: ghQuery({
      label: "label-candidates",
      normalize: pullRequestReferenceInput,
      revision: byPullRequest,
      read: readPullRequestLabelCandidates,
    }),
    reviewerCandidates: reviewerCandidatesQuery,
    reviewerSearch: reviewerCandidatesQuery,
    reviewGuide: constantQuery("review-guide", NO_REVIEW_GUIDE) as (
      target: PullRequestQueryTarget<PullRequestRef>,
    ) => Atom.Atom<AsyncResult.AsyncResult<PullRequestReviewGuideResult, PullRequestError>>,
    generateReviewGuide: {
      label: "paddock-pull-requests:generate-review-guide",
      run: () =>
        Effect.fail(
          new PullRequestOperationError({
            operation: "generateReviewGuide",
            detail: "Review guides are not available.",
          }),
        ),
    } satisfies AtomCommand<
      PullRequestQueryTarget<PullRequestRef>,
      PullRequestReviewGuideResult,
      PullRequestError
    >,
    threadComments: ghCommand("thread-comments", readPullRequestThreadComments, { write: false }),
    diffFileContents: ghCommand("diff-file-contents", readPullRequestDiffFileContents, {
      write: false,
    }),
    setFilesViewed: ghCommand("set-files-viewed", setPullRequestFilesViewed, { write: false }),
    runAction: ghCommand(
      "run-action",
      async (
        exec,
        cwd,
        {
          resolveMergeMethod,
          ...input
        }: PullRequestActionInput & {
          readonly resolveMergeMethod?: (detail: PullRequestDetail) => PullRequestMergeMethod;
        },
      ): Promise<PullRequestSummary | undefined> => {
        const merging = input.action === "merge" || input.action === "enable-auto-merge";
        if (!merging || (input.mergeMethod !== undefined && resolveMergeMethod === undefined)) {
          await runPullRequestAction(exec, cwd, input);
          return undefined;
        }
        const current = await readPullRequestDetail(exec, cwd, input);
        if (
          current.state !== "open" ||
          current.isDraft ||
          !current.viewerPermissions.actions.includes(input.action)
        ) {
          throw new PullRequestOperationError({
            operation: "runAction",
            detail: "This pull request cannot be merged.",
          });
        }
        await runPullRequestAction(exec, cwd, {
          ...input,
          mergeMethod: resolveMergeMethod?.(current) ?? firstAllowedMergeMethod(current),
          ...(input.action === "merge" &&
          input.expectedHeadSha === undefined &&
          current.headSha !== undefined
            ? { expectedHeadSha: current.headSha }
            : {}),
        });
        return pullRequestSummaryOf(await readPullRequestDetail(exec, cwd, input));
      },
      { write: true },
    ),
    update: ghCommand("update", updatePullRequest, { write: true }),
    comment: ghCommand("comment", commentOnPullRequest, { write: true }),
    updateComment: ghCommand("update-comment", updatePullRequestComment, { write: true }),
    submitReview: ghCommand("submit-review", submitPullRequestReview, { write: true }),
    replyToThread: ghCommand("reply-to-thread", replyToPullRequestThread, { write: true }),
    requestReviewers: ghCommand("request-reviewers", requestPullRequestReviewers, { write: true }),
    setLabels: ghCommand("set-labels", setPullRequestLabels, { write: true }),
    setThreadResolution: ghCommand("set-thread-resolution", setPullRequestThreadResolution, {
      write: true,
    }),
    setReaction: ghCommand("set-reaction", setPullRequestReaction, { write: true }),
    invalidate: {
      label: "paddock-pull-requests:invalidate",
      run: (registry, target) =>
        Effect.sync(() => {
          options.sandbox.userAction(target.environmentId);
          if (target.input.reference === undefined)
            bump(registry, environmentRevision(target.environmentId));
          else invalidatePullRequest(registry, target.environmentId, target.input.reference);
        }),
    } satisfies AtomCommand<PullRequestQueryTarget<PullRequestInvalidateInput>, void, never>,
  };

  const linkedSummaries = Atom.family(
    (source: Atom.Atom<AsyncResult.AsyncResult<PullRequestDetail, PullRequestError>>) =>
      Atom.map(source, AsyncResult.map(pullRequestSummaryOf)),
  );

  const linkedPullRequestDetailAtom = (target: PullRequestQueryTarget<PullRequestRef>) =>
    linkedSummaries(detailQuery(target));
  return { pullRequestEnvironment, linkedPullRequestDetailAtom };
}
