import { findProjectOnChangeRequestHost } from "@t3tools/client-runtime/change-request-links";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { useAtomValue } from "@effect/atom-react";
import type { Session } from "@paddockai/client";
import { AGENT_WORKSPACE_PATH } from "@t3tools/client-runtime/agent-files";
import type { GitExec } from "@t3tools/client-runtime/paddock-git";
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
} from "@t3tools/client-runtime/paddock-pull-requests";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  applyPullRequestSummaryEdits,
  comparePullRequestSummaries,
  newestPullRequestSummary,
  pullRequestPendingEditsFor,
  pullRequestHostAnswer,
  type PullRequestPendingEdit,
} from "@t3tools/client-runtime/state/pull-requests";
import {
  type AtomCommand,
  createAtomCommandScheduler,
  revalidateOnMount,
} from "@t3tools/client-runtime/state/runtime";

export { newestPullRequestSummary };
import {
  ProjectId,
  PullRequestListResult,
  PullRequestOperationError,
  PullRequestUnavailableError,
  ThreadId,
  type EnvironmentId,
  type PullRequestActionInput,
  type PullRequestChangeBreakdown,
  type PullRequestChecksState,
  type PullRequestDetail,
  type PullRequestDiffInput,
  type PullRequestFilesViewedResult,
  type PullRequestFilterOptions,
  type PullRequestFilterOptionsInput,
  type PullRequestInvalidateInput,
  type PullRequestLinkedThreadsResult,
  type PullRequestListEntry,
  type PullRequestListInput,
  type PullRequestListStatsInput,
  type PullRequestMergeMethod,
  type PullRequestRef,
  type PullRequestReviewGuideResult,
  type PullRequestStack,
  type PullRequestSummary,
  type RepositoryIdentity,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import {
  resolveThreadPullRequestBadge,
  threadPullRequestKeyOf,
  visibleThreadPullRequests,
} from "@t3tools/client-runtime/thread-pull-requests";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  UNDATED_PULL_REQUEST_UPDATED_AT,
  mergePullRequestLists,
  type EnvironmentPullRequestStat,
  type MergedPullRequestList,
} from "../components/pullRequest/pullRequestList.logic";
import {
  readPullRequestDetailSnapshot,
  writePullRequestDetailSnapshot,
} from "../components/pullRequest/pullRequestDetail.logic";
import { pullRequestChecksState } from "../components/pullRequest/pullRequestPresentation";
import { getDocumentActivity } from "../lib/documentActivity";
import { agentSessionsAtom } from "./paddockSessions";
import { formatEnvironmentQueryError } from "./query";
import { environmentProjects } from "./projects";
import { environmentThreadShells } from "./threads";
import { agentGitExec } from "./vcs";

export interface ObservedPullRequestSummary {
  readonly summary: PullRequestSummary;
  /** Client arrival time, the only ordering older servers leave us for same-dated snapshots. */
  readonly observedAt: number;
}

/** A stored snapshot carries no edit, so a shared summary dated the same wins over it. */
export function newestDisplayedPullRequestSummary(
  detail: PullRequestSummary | null,
  fromSnapshot: boolean,
  shared: PullRequestSummary | null,
  reference: PullRequestRef,
  edits: ReadonlyArray<PullRequestPendingEdit>,
): PullRequestSummary | null {
  // With no shared summary the snapshot is all there is, and no answer applied its edits yet.
  return applyPullRequestSummaryEdits(
    reference,
    fromSnapshot
      ? newestPullRequestSummary(detail, shared)
      : newestPullRequestSummary(shared, detail),
    edits,
  );
}

export function pullRequestListEntryToSummary(entry: PullRequestListEntry): PullRequestSummary {
  return {
    provider: entry.provider,
    projectId: entry.projectId,
    repository: entry.repository,
    number: entry.number,
    title: entry.title,
    url: entry.url,
    state: entry.state,
    isDraft: entry.isDraft,
    headBranch: entry.headBranch,
    baseBranch: entry.baseBranch,
    updatedAt: entry.updatedAt,
    ...(entry.observedAt === undefined ? {} : { observedAt: entry.observedAt }),
    author: entry.author,
    ...(entry.reviewDecision === undefined ? {} : { reviewDecision: entry.reviewDecision }),
    ...(entry.checksState === undefined ? {} : { checksState: entry.checksState }),
    mergeability: entry.mergeability,
  };
}

function projectRepositoryIdentity(
  get: <A>(atom: Atom.Atom<A>) => A,
  environmentId: EnvironmentId,
  reference: PullRequestRef,
) {
  return get(environmentProjects.projectAtom(scopeProjectRef(environmentId, reference.projectId)))
    ?.repositoryIdentity;
}

export function pullRequestObservationReference(
  reference: PullRequestRef,
  identity: RepositoryIdentity | null | undefined,
): PullRequestRef {
  const host = identity?.provider
    ? sourceControlClients.changeRequestHost(identity, identity.provider)
    : null;
  const selector = identity?.provider
    ? sourceControlClients.get(identity.provider).repositorySelector?.(identity)
    : undefined;
  if (selector !== undefined && !reference.repository.includes("/")) {
    if (
      selector?.toLowerCase() !== reference.repository.toLowerCase() ||
      (reference.host !== undefined && reference.host.toLowerCase() !== host)
    )
      return reference;
    const [projectHost, ...path] = identity?.canonicalKey.split("/") ?? [];
    if (projectHost && path.length > 0) {
      return { ...reference, host: projectHost, repository: path.join("/") };
    }
  }
  return host === null || reference.host !== undefined ? reference : { ...reference, host };
}

function pullRequestSummaryKey(environmentId: EnvironmentId, reference: PullRequestRef): string {
  return JSON.stringify([
    environmentId,
    reference.projectId,
    reference.host === undefined
      ? [reference.repository.toLowerCase(), reference.number]
      : threadPullRequestKeyOf({ ...reference, host: reference.host }),
  ]);
}

function checkoutObservationKey(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  reference: PullRequestRef,
): string {
  return pullRequestSummaryKey(
    environmentId,
    pullRequestObservationReference(
      reference,
      projectRepositoryIdentity((atom) => registry.get(atom), environmentId, reference),
    ),
  );
}

export function newestPullRequestObservation(
  current: ObservedPullRequestSummary | null,
  incoming: ObservedPullRequestSummary | null,
): ObservedPullRequestSummary | null {
  if (current === null) return incoming;
  if (incoming === null) return current;
  let order = comparePullRequestSummaries(current.summary, incoming.summary);
  if (
    order === 0 &&
    current.summary.observedAt === undefined &&
    incoming.summary.observedAt === undefined
  ) {
    order = incoming.observedAt - current.observedAt;
  }
  if (!(order > 0)) return current;
  // A sparse summary must not erase known status, or carry old detail stats into a new list read.
  return {
    ...incoming,
    summary: {
      ...incoming.summary,
      isDraft: incoming.summary.isDraft ?? current.summary.isDraft,
      mergeability: incoming.summary.mergeability ?? current.summary.mergeability,
      reviewDecision:
        incoming.summary.reviewDecision === undefined
          ? current.summary.reviewDecision
          : incoming.summary.reviewDecision,
      checksState:
        incoming.summary.checksState === undefined
          ? current.summary.checksState
          : incoming.summary.checksState,
    },
  };
}

export interface ObservedPullRequestChecks {
  readonly checksState: PullRequestChecksState | null;
  /** Server read time, when the server reports one. */
  readonly readAt: number | undefined;
  /** Client arrival time. */
  readonly observedAt: number;
}

/**
 * Checks are reread far more often than the rest of a pull request, so they keep their own
 * freshness: a checks read must not carry old metadata forward, and a list read must not take
 * back newer checks.
 */
export interface PullRequestObservations {
  readonly metadata: ObservedPullRequestSummary | null;
  readonly checks: ObservedPullRequestChecks | null;
}

const noObservations: PullRequestObservations = { metadata: null, checks: null };

const pullRequestObservationsAtom = Atom.family((key: string) =>
  Atom.make<PullRequestObservations>(noObservations).pipe(
    Atom.setIdleTTL(5 * 60_000),
    Atom.withLabel(`web-pull-requests:observations:${key}`),
  ),
);

export function observePullRequestChecks(
  current: PullRequestObservations,
  incoming: ObservedPullRequestChecks,
): PullRequestObservations {
  const previous = current.checks;
  const newer =
    previous === null ||
    (previous.readAt !== undefined && incoming.readAt !== undefined
      ? incoming.readAt >= previous.readAt
      : incoming.observedAt >= previous.observedAt);
  return newer ? { ...current, checks: incoming } : current;
}

export function observePullRequestMetadata(
  current: PullRequestObservations,
  incoming: ObservedPullRequestSummary,
): PullRequestObservations {
  const metadata = newestPullRequestObservation(current.metadata, incoming);
  const next = metadata === current.metadata ? current : { ...current, metadata };
  const { checksState } = incoming.summary;
  return checksState === undefined
    ? next
    : observePullRequestChecks(next, {
        checksState,
        readAt: incoming.summary.observedAt,
        observedAt: incoming.observedAt,
      });
}

const summariesWithChecks = new WeakMap<PullRequestSummary, PullRequestSummary>();

/**
 * One object per metadata and checks state: checks are reread often, and every sidebar row on the
 * pull request re-renders for a new summary.
 */
export function observedPullRequestSummary(
  observations: PullRequestObservations,
): PullRequestSummary | null {
  const { metadata, checks } = observations;
  if (metadata === null) return null;
  if (checks === null) return metadata.summary;
  const cached = summariesWithChecks.get(metadata.summary);
  if (cached?.checksState === checks.checksState) return cached;
  const summary = { ...metadata.summary, checksState: checks.checksState };
  summariesWithChecks.set(metadata.summary, summary);
  return summary;
}

function recordObservation(
  registry: AtomRegistry.AtomRegistry,
  key: string,
  observe: (current: PullRequestObservations) => PullRequestObservations,
): void {
  registry.modify(pullRequestObservationsAtom(key), (previous) => {
    const next = observe(previous);
    return next === previous ? [false, previous] : [true, next];
  });
}

function observePullRequestSummary(
  registry: AtomRegistry.AtomRegistry,
  key: string,
  summary: PullRequestSummary,
  observedAt: number,
): void {
  recordObservation(registry, key, (current) =>
    observePullRequestMetadata(current, { summary, observedAt }),
  );
}

// Reading localStorage throws where the browser blocks storage; that must not break the page.
function snapshotStorage(): Storage | undefined {
  if (typeof window === "undefined") return undefined;
  try {
    return window.localStorage;
  } catch {
    return undefined;
  }
}

type ListAnswerStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

const LIST_SCOPE_INDEX_KEY = "t3.pullRequests.listScopes";
const LIST_SCOPE_KEY_PREFIX = "t3.pullRequests.listScope:";
const LEGACY_SNAPSHOT_KEY_PREFIX = "t3.pullRequests.list:";
const LIST_ANSWER_MAX_ENTRIES = 99;
/**
 * A scope holds a page of rows per environment, so only the scopes visited most recently are
 * kept. Eviction drops a whole scope, never one environment's answer, so a restored list is never
 * missing environments that did answer.
 */
const LIST_SCOPE_MAX_KEPT = 8;
const listScopeCodec = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.toCodecJson(PullRequestListResult)),
);
const decodeListScope = Schema.decodeUnknownOption(listScopeCodec);
const encodeListScope = Schema.encodeOption(listScopeCodec);
const decodeListScopeIndex = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Array(Schema.String)),
);
const sweptStorages = new WeakSet<ListAnswerStorage>();

/**
 * The project assignment is left out: a cold start asks before the project shells load, when
 * every environment is asked for all of its projects, while the answers were remembered after
 * overlapping projects were split between environments. Each environment's answer covers only
 * its assigned projects, so the scope's answers together still cover the whole scope.
 */
const listScopeKey = ({ projectIds: _projectIds, ...scope }: PullRequestListInput) =>
  `${LIST_SCOPE_KEY_PREFIX}${JSON.stringify(scope)}`;

function readListScope(storage: ListAnswerStorage | undefined, key: string) {
  let raw: string | null = null;
  try {
    raw = storage?.getItem(key) ?? null;
  } catch {}
  return Option.getOrElse(decodeListScope(raw), (): Record<string, PullRequestListResult> => ({}));
}

/** The single composite snapshot this replaced is never read again. */
function sweepLegacySnapshots(storage: ListAnswerStorage): void {
  if (sweptStorages.has(storage)) return;
  sweptStorages.add(storage);
  const legacy: string[] = [];
  for (let index = 0; index < storage.length; index++) {
    const key = storage.key(index);
    if (key?.startsWith(LEGACY_SNAPSHOT_KEY_PREFIX)) legacy.push(key);
  }
  for (const key of legacy) storage.removeItem(key);
}

/**
 * Keeps what a cold start can show before the host answers again. Searches, continuation pages
 * and grown pages are never shown that way, so only first-page reads are kept. Failures and
 * cursors are dropped: they describe the moment of the read, and a restored list must not
 * continue from it.
 */
export function rememberPullRequestListAnswer(
  storage: ListAnswerStorage | undefined,
  target: EnvironmentQueryTarget<PullRequestListInput>,
  answer: PullRequestListResult,
): void {
  const { input } = target;
  if (storage === undefined || input.query !== undefined || input.cursors !== undefined) return;
  if (input.limit !== undefined && input.limit > LIST_ANSWER_MAX_ENTRIES) return;
  const key = listScopeKey(input);
  try {
    sweepLegacySnapshots(storage);
    const scope = readListScope(storage, key);
    // An answer for some projects replaces only their rows. A repository this environment no
    // longer owns stays covered until the environment that took it over answers; the next answer
    // for all of the environment's projects, which every cold start asks for, drops them.
    const assigned = input.projectIds === undefined ? undefined : new Set(input.projectIds);
    const retained =
      assigned === undefined
        ? []
        : (scope[target.environmentId]?.entries ?? []).filter(
            (entry) => !assigned.has(entry.projectId),
          );
    const encoded = encodeListScope({
      ...scope,
      [target.environmentId]: {
        ...answer,
        // The fresh rows come first, so retained rows only fill what is left of the page.
        entries: [...answer.entries, ...retained].slice(0, LIST_ANSWER_MAX_ENTRIES),
        errors: [],
        nextCursors: {},
      },
    });
    if (Option.isNone(encoded)) return;
    const index = Option.getOrElse(
      decodeListScopeIndex(storage.getItem(LIST_SCOPE_INDEX_KEY)),
      () => [],
    );
    const kept = [key, ...index.filter((held) => held !== key)];
    for (const evicted of kept.slice(LIST_SCOPE_MAX_KEPT)) storage.removeItem(evicted);
    storage.setItem(key, encoded.value);
    storage.setItem(LIST_SCOPE_INDEX_KEY, JSON.stringify(kept.slice(0, LIST_SCOPE_MAX_KEPT)));
  } catch {}
}

/**
 * The kept answers for these reads, merged the way live answers are. An environment without a
 * kept answer is left out rather than failing the restore: one whose projects were all assigned
 * to another environment was never asked, and its pull requests are in that environment's answer.
 */
export function restorePullRequestList(
  storage: ListAnswerStorage | undefined,
  targets: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>>,
): MergedPullRequestList | null {
  const scopes = new Map<string, Record<string, PullRequestListResult>>();
  const answers: Array<readonly [EnvironmentId, PullRequestListResult]> = [];
  for (const target of targets) {
    const key = listScopeKey(target.input);
    const scope = scopes.get(key) ?? readListScope(storage, key);
    scopes.set(key, scope);
    const answer = scope[target.environmentId];
    if (answer !== undefined) answers.push([target.environmentId, answer]);
  }
  const merged = mergePullRequestLists(answers);
  if (merged === null) return null;
  // Answers kept before the projects were reassigned between environments can overlap.
  const seen = new Set<string>();
  const entries = merged.entries.filter((entry) => {
    const key = `${entry.host}:${entry.repository}#${entry.number}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return { ...merged, entries };
}

export function restoredPullRequestList(
  targets: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>>,
): MergedPullRequestList | null {
  return restorePullRequestList(snapshotStorage(), targets);
}

const filesViewedAnswerListeners = new Map<
  string,
  Set<(answer: PullRequestFilesViewedResult) => void>
>();

function filesViewedAnswerKey({ environmentId, input }: EnvironmentQueryTarget<PullRequestRef>) {
  return JSON.stringify([environmentId, referenceInput(input)]);
}

export function subscribePullRequestFilesViewedAnswers(
  target: EnvironmentQueryTarget<PullRequestRef>,
  onAnswer: (answer: PullRequestFilesViewedResult) => void,
) {
  const key = filesViewedAnswerKey(target);
  let listeners = filesViewedAnswerListeners.get(key);
  if (listeners === undefined) filesViewedAnswerListeners.set(key, (listeners = new Set()));
  listeners.add(onAnswer);
  return () => {
    listeners.delete(onAnswer);
    if (listeners.size === 0) filesViewedAnswerListeners.delete(key);
  };
}

export function observePullRequestListAnswer(
  { environmentId, input }: EnvironmentQueryTarget<PullRequestListInput>,
  answer: PullRequestListResult,
  registry: AtomRegistry.AtomRegistry,
): void {
  const observedAt = Date.now();
  rememberPullRequestListAnswer(snapshotStorage(), { environmentId, input }, answer);
  for (const entry of answer.entries) {
    observePullRequestSummary(
      registry,
      checkoutObservationKey(registry, environmentId, entry),
      pullRequestListEntryToSummary(entry),
      observedAt,
    );
  }
}

export function observePullRequestDetailAnswer(
  { environmentId, input }: EnvironmentQueryTarget<PullRequestRef>,
  detail: PullRequestDetail,
  registry: AtomRegistry.AtomRegistry,
): void {
  writePullRequestDetailSnapshot(snapshotStorage(), environmentId, input, detail);
  observePullRequestSummary(
    registry,
    checkoutObservationKey(registry, environmentId, input),
    { ...detail, checksState: pullRequestChecksState(detail.checks) },
    Date.now(),
  );
}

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
    try: () => run(agentGitExec(environmentId), AGENT_WORKSPACE_PATH),
    catch: (cause) => toPullRequestError(operation, cause),
  });
}

function referenceInput({ projectId, host, repository, number }: PullRequestRef): PullRequestRef {
  return { projectId, ...(host === undefined ? {} : { host }), repository, number };
}

function listInput(input: PullRequestListInput): PullRequestListInput {
  const { state, involvement, filters, projectId, projectIds, host, limit, cursors, query } = input;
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
    ...referenceInput(input),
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

function ghQuery<Input, A>(options: {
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
  readonly onAnswer?: (
    target: EnvironmentQueryTarget<Input>,
    value: A,
    registry: AtomRegistry.AtomRegistry,
  ) => void;
}) {
  const family = Atom.family((key: string) => {
    const [environmentId, input] = JSON.parse(key) as [EnvironmentId, Input];
    return Atom.make((get) => {
      get(environmentRevision(environmentId));
      get(options.revision(environmentId, input as never));
      const pollMs = options.pollMs;
      if (pollMs !== undefined) {
        const poll = setInterval(() => {
          if (getDocumentActivity().visible) get.refreshSelf();
        }, pollMs);
        get.addFinalizer(() => clearInterval(poll));
      }
      return ghEffect(options.label, environmentId, (exec, cwd) =>
        options.read(exec, cwd, input, environmentId),
      ).pipe(
        Effect.tap((value) =>
          Effect.sync(() => options.onAnswer?.({ environmentId, input }, value, get.registry)),
        ),
      );
    }).pipe(
      Atom.setIdleTTL(5 * 60_000),
      Atom.withLabel(`paddock-pull-requests:${options.label}:${key}`),
    );
  });
  return (target: EnvironmentQueryTarget<Input>) =>
    family(JSON.stringify([target.environmentId, options.normalize(target.input)]));
}

function constantQuery<A>(label: string, value: A) {
  const atom = Atom.make(AsyncResult.success<A, PullRequestError>(value)).pipe(
    Atom.withLabel(`paddock-pull-requests:${label}`),
  );
  return (_target: EnvironmentQueryTarget<unknown>) => atom;
}

const scheduler = createAtomCommandScheduler();

function ghCommand<Input extends PullRequestRef, A>(
  label: string,
  run: (exec: GitExec, cwd: string, input: Input) => Promise<A>,
  options: { readonly write: boolean },
): AtomCommand<EnvironmentQueryTarget<Input>, A, PullRequestError> {
  return {
    label: `paddock-pull-requests:${label}`,
    run: (registry, target) => {
      const effect = ghEffect(label, target.environmentId, (exec, cwd) =>
        run(exec, cwd, target.input),
      );
      return options.write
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
        projectId: ProjectId.make(session.agentId),
        title: typeof title === "string" ? title : "",
        archivedAt: archived === "true" ? session.summary.lastActivityAt : null,
      },
    ];
  });
  return AsyncResult.success({ threads });
}

const linkedThreadsFamily = Atom.family((key: string) => {
  const [environmentId, input] = JSON.parse(key) as [EnvironmentId, PullRequestRef];
  return Atom.make((get) => linkedThreadsOf(get(agentSessionsAtom(environmentId)), input)).pipe(
    Atom.withLabel(`paddock-pull-requests:linked-threads:${key}`),
  );
});

const linkedThreads = (target: EnvironmentQueryTarget<PullRequestRef>) =>
  linkedThreadsFamily(JSON.stringify([target.environmentId, referenceInput(target.input)]));

const refreshesFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    AsyncResult.success<number, PullRequestError>(
      get(environmentRevision(environmentId)) + get(listRevision(environmentId)),
    ),
  ),
);

const detailQuery = ghQuery<PullRequestRef, PullRequestDetail>({
  label: "detail",
  normalize: referenceInput,
  revision: byPullRequest,
  pollMs: DETAIL_POLL_MS,
  read: readPullRequestDetail,
  onAnswer: observePullRequestDetailAnswer,
});

const freshDetail = Atom.family(
  (source: Atom.Atom<AsyncResult.AsyncResult<PullRequestDetail, PullRequestError>>) =>
    source.pipe(revalidateOnMount(0)),
);

const detail = (target: EnvironmentQueryTarget<PullRequestRef>) =>
  target.input.allowStale === false ? freshDetail(detailQuery(target)) : detailQuery(target);

const previewQuery = ghQuery({
  label: "preview",
  normalize: referenceInput,
  revision: byPullRequest,
  read: (exec, cwd, input: PullRequestRef) => readPullRequestPreview(exec, cwd, input, Date.now()),
});

const reviewerCandidatesQuery = ghQuery({
  label: "reviewer-candidates",
  normalize: (input: PullRequestRef & { readonly query?: string }) => ({
    ...referenceInput(input),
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

export const pullRequestEnvironment = {
  refreshes: (target: EnvironmentQueryTarget<Readonly<Record<string, never>>>) =>
    refreshesFamily(target.environmentId),
  linkedThreads,
  linkedThreadsUncached: linkedThreads,
  list: ghQuery<PullRequestListInput, PullRequestListResult>({
    label: "list",
    normalize: listInput,
    revision: byList,
    read: (exec, cwd, input, environmentId) =>
      listPullRequests(exec, cwd, ProjectId.make(environmentId), input),
    onAnswer: observePullRequestListAnswer,
  }),
  listStats: ghQuery({
    label: "list-stats",
    normalize: (input: PullRequestListStatsInput) => ({ refs: input.refs.map(referenceInput) }),
    revision: byList,
    read: (exec, cwd, input: PullRequestListStatsInput) =>
      readPullRequestStats(exec, cwd, input.refs),
  }),
  filterOptions: constantQuery("filter-options", NO_FILTER_OPTIONS) as (
    target: EnvironmentQueryTarget<PullRequestFilterOptionsInput>,
  ) => Atom.Atom<AsyncResult.AsyncResult<PullRequestFilterOptions, PullRequestError>>,
  detail,
  preview: previewQuery,
  previewCard: previewQuery,
  checks: ghQuery({
    label: "checks",
    normalize: referenceInput,
    revision: byPullRequest,
    read: (exec, cwd, input: PullRequestRef) => readPullRequestChecks(exec, cwd, input, Date.now()),
    onAnswer: ({ environmentId, input }, checks, registry) => {
      recordObservation(
        registry,
        checkoutObservationKey(registry, environmentId, input),
        (current) =>
          observePullRequestChecks(current, {
            checksState: pullRequestChecksState(checks.checks),
            readAt: checks.observedAt,
            observedAt: Date.now(),
          }),
      );
    },
  }),
  activity: ghQuery({
    label: "activity",
    normalize: referenceInput,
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
    normalize: referenceInput,
    revision: byPullRequest,
    read: readPullRequestFilesViewed,
    onAnswer: (target, answer) => {
      for (const listener of filesViewedAnswerListeners.get(filesViewedAnswerKey(target)) ?? [])
        listener(answer);
    },
  }),
  changeBreakdown: constantQuery<PullRequestChangeBreakdown>("change-breakdown", null) as (
    target: EnvironmentQueryTarget<PullRequestRef>,
  ) => Atom.Atom<AsyncResult.AsyncResult<PullRequestChangeBreakdown, PullRequestError>>,
  labelCandidates: ghQuery({
    label: "label-candidates",
    normalize: referenceInput,
    revision: byPullRequest,
    read: readPullRequestLabelCandidates,
  }),
  reviewerCandidates: reviewerCandidatesQuery,
  reviewerSearch: reviewerCandidatesQuery,
  reviewGuide: constantQuery("review-guide", NO_REVIEW_GUIDE) as (
    target: EnvironmentQueryTarget<PullRequestRef>,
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
    EnvironmentQueryTarget<PullRequestRef>,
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
      Effect.sync(() =>
        target.input.reference === undefined
          ? bump(registry, environmentRevision(target.environmentId))
          : invalidatePullRequest(registry, target.environmentId, target.input.reference),
      ),
  } satisfies AtomCommand<EnvironmentQueryTarget<PullRequestInvalidateInput>, void, never>,
};

const linkedSummaries = Atom.family(
  (source: Atom.Atom<AsyncResult.AsyncResult<PullRequestDetail, PullRequestError>>) =>
    Atom.map(source, AsyncResult.map(pullRequestSummaryOf)),
);

export const linkedPullRequestDetailAtom = (target: EnvironmentQueryTarget<PullRequestRef>) =>
  linkedSummaries(detailQuery(target));

export function threadPullRequestLinkToSummary(
  link: ThreadPullRequestLink,
  projectId: ProjectId,
): PullRequestSummary | null {
  if (link.snapshot === null) return null;
  return {
    ...link.snapshot,
    provider: (
      sourceControlClients.findByChangeRequestUrl(link.url) ?? sourceControlClients.get(undefined)
    ).kind,
    projectId,
    repository: link.repository,
    number: link.number,
    url: link.url,
    // Undated links supply fallback fields and can still establish a final merged state.
    updatedAt: link.snapshot.updatedAt ?? UNDATED_PULL_REQUEST_UPDATED_AT,
  };
}

function savedPullRequestKey(
  environmentId: EnvironmentId,
  reference: Pick<PullRequestRef, "host" | "repository" | "number">,
): string {
  return reference.host === undefined
    ? ""
    : `${environmentId}:${threadPullRequestKeyOf({ ...reference, host: reference.host })}`;
}

const savedPullRequestSummariesAtom = Atom.make((get) => {
  const summaries = new Map<string, PullRequestSummary>();
  for (const thread of get(environmentThreadShells.threadShellsAtom)) {
    for (const link of visibleThreadPullRequests(thread.pullRequests)) {
      const summary = threadPullRequestLinkToSummary(link, thread.projectId);
      if (summary === null) continue;
      const key = savedPullRequestKey(thread.environmentId, link);
      summaries.set(key, newestPullRequestSummary(summaries.get(key) ?? null, summary) ?? summary);
    }
  }
  return summaries;
});

const savedPullRequestSummaryAtom = Atom.family((key: string) =>
  Atom.make((get) => get(savedPullRequestSummariesAtom).get(key) ?? null).pipe(
    Atom.withEquality((previous, next) => JSON.stringify(previous) === JSON.stringify(next)),
    Atom.setIdleTTL(5 * 60_000),
  ),
);

export function observedPullRequestTitle(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  reference: PullRequestRef,
): string | null {
  return (
    registry.get(
      pullRequestObservationsAtom(checkoutObservationKey(registry, environmentId, reference)),
    ).metadata?.summary.title ?? null
  );
}

function restoreSharedPullRequestDetail(
  environmentId: EnvironmentId,
  reference: PullRequestRef,
  observationReference: PullRequestRef,
  identity: RepositoryIdentity | null | undefined,
): PullRequestSummary | null {
  const storage = snapshotStorage();
  let detail = readPullRequestDetailSnapshot(storage, environmentId, reference);
  if (!identity?.provider || observationReference.host === undefined) return detail;

  const provider = sourceControlClients.get(identity.provider);
  const hosted = { ...observationReference, host: observationReference.host };
  // A hostless cache entry can predate a change to the checkout's remote, so share only its own.
  const matches = (cached: PullRequestDetail | null): cached is PullRequestDetail => {
    const link =
      cached === null ? undefined : sourceControlClients.parseChangeRequestUrl(cached.url)?.link;
    return link !== undefined && threadPullRequestKeyOf(link) === threadPullRequestKeyOf(hosted);
  };
  if (!matches(detail)) detail = null;
  const [projectHost, ...projectPath] = identity.canonicalKey.split("/");
  if (!projectHost || projectPath.length === 0) return detail;
  const ownKey = threadPullRequestKeyOf({
    host: projectHost,
    repository: projectPath.join("/"),
    number: reference.number,
  });
  if (threadPullRequestKeyOf(hosted) !== ownKey) return detail;

  const checkout = {
    ...reference,
    host: provider.checkoutChangeRequestHost(identity) ?? undefined,
    repository: sourceControlClients.repositorySelector(identity) ?? hosted.repository,
  };
  // Each cache key still uses the original RPC selector.
  for (const alternate of [hosted, checkout]) {
    const cached = readPullRequestDetailSnapshot(storage, environmentId, alternate);
    if (matches(cached) && newestPullRequestSummary(detail, cached) === cached) detail = cached;
  }
  return detail;
}

const emptyPullRequestSummaryAtom = Atom.make(null);

const sharedPullRequestSummaries = Atom.family((key: string) => {
  const [environmentId, reference, restoreDetail] = JSON.parse(key) as [
    EnvironmentId,
    PullRequestRef,
    boolean,
  ];
  return Atom.make((get) => {
    const identity = projectRepositoryIdentity(get, environmentId, reference);
    const observationReference = pullRequestObservationReference(reference, identity);
    const observed = observedPullRequestSummary(
      get(pullRequestObservationsAtom(pullRequestSummaryKey(environmentId, observationReference))),
    );
    const saved = get(
      savedPullRequestSummaryAtom(savedPullRequestKey(environmentId, observationReference)),
    );
    const cached = restoreDetail
      ? restoreSharedPullRequestDetail(environmentId, reference, observationReference, identity)
      : null;
    const remembered = newestPullRequestSummary(saved, cached);
    const summary = newestPullRequestSummary(remembered, observed);
    const withDraft =
      summary !== null && summary.isDraft === undefined && remembered?.isDraft !== undefined
        ? { ...summary, isDraft: remembered.isDraft }
        : summary;
    return applyPullRequestSummaryEdits(
      reference,
      withDraft,
      get(pullRequestPendingEditsFor(environmentId, reference)),
    );
  }).pipe(Atom.withEquality((previous, next) => JSON.stringify(previous) === JSON.stringify(next)));
});

/** Reconciles list, detail, checks and linked-summary answers with the thread's saved link. */
export function sharedPullRequestSummaryAtom(
  environmentId: EnvironmentId | null,
  reference: PullRequestRef | null,
  restoreDetail = false,
): Atom.Atom<PullRequestSummary | null> {
  if (environmentId === null || reference === null) return emptyPullRequestSummaryAtom;
  const { projectId, host, repository, number } = reference;
  return sharedPullRequestSummaries(
    JSON.stringify([environmentId, { projectId, host, repository, number }, restoreDetail]),
  );
}

export function useSharedPullRequestSummary(
  environmentId: EnvironmentId | null,
  reference: PullRequestRef | null,
  options: { readonly restoreDetail?: boolean } = {},
): PullRequestSummary | null {
  return useAtomValue(
    sharedPullRequestSummaryAtom(environmentId, reference, options.restoreDetail),
  );
}
type LinkedPullRequestIdentity = Pick<ThreadPullRequestLink, "host" | "repository" | "number">;

export function linkedThreadPullRequestReference(
  projects: ReadonlyArray<EnvironmentProject>,
  environmentId: EnvironmentId,
  threadProjectId: ProjectId | null,
  { host, repository, number }: LinkedPullRequestIdentity,
): PullRequestRef | null {
  const link = { host, repository, number };
  const candidates = projects.filter((project) => project.environmentId === environmentId);
  const own = candidates.find((candidate) => candidate.id === threadProjectId);
  const ordered =
    own === undefined ? candidates : [own, ...candidates.filter((candidate) => candidate !== own)];
  const projectId = findProjectOnChangeRequestHost(ordered, link)?.id ?? threadProjectId;
  return projectId === null ? null : { projectId, ...link };
}

const linkedThreadPullRequestSummaries = Atom.family((key: string) => {
  const [environmentId, projectId, link] = JSON.parse(key) as [
    EnvironmentId,
    ProjectId | null,
    LinkedPullRequestIdentity,
  ];
  return Atom.make((get) =>
    get(
      sharedPullRequestSummaryAtom(
        environmentId,
        linkedThreadPullRequestReference(
          get(environmentProjects.projectsAtom),
          environmentId,
          projectId,
          link,
        ),
        true,
      ),
    ),
  );
});

function linkedThreadPullRequestSummaryAtom(
  environmentId: EnvironmentId | null,
  projectId: ProjectId | null,
  link: LinkedPullRequestIdentity | null,
) {
  if (environmentId === null || link === null) return emptyPullRequestSummaryAtom;
  const { host, repository, number } = link;
  return linkedThreadPullRequestSummaries(
    JSON.stringify([environmentId, projectId, { host, repository, number }]),
  );
}

export function useLinkedThreadPullRequestSummary(
  environmentId: EnvironmentId | null,
  projectId: ProjectId | null,
  link: LinkedPullRequestIdentity | null,
) {
  return useAtomValue(linkedThreadPullRequestSummaryAtom(environmentId, projectId, link));
}

const emptyThreadPullRequestBadge = Atom.make(null);
const threadPullRequestBadges = Atom.family((key: string) => {
  const [environmentId, projectId, links] = JSON.parse(key) as [
    EnvironmentId,
    ProjectId,
    ReadonlyArray<ThreadPullRequestLink>,
  ];
  return Atom.make((get) =>
    resolveThreadPullRequestBadge(
      links,
      (link) =>
        get(linkedThreadPullRequestSummaryAtom(environmentId, projectId, link)) ?? link.snapshot,
    ),
  ).pipe(Atom.withEquality((previous, next) => JSON.stringify(previous) === JSON.stringify(next)));
});

export function useSharedThreadPullRequestBadge(
  environmentId: EnvironmentId,
  projectId: ProjectId | undefined,
  links: ReadonlyArray<ThreadPullRequestLink> | undefined,
) {
  return useAtomValue(
    projectId === undefined || !links?.length
      ? emptyThreadPullRequestBadge
      : threadPullRequestBadges(JSON.stringify([environmentId, projectId, links])),
  );
}

const noPullRequestStack = Atom.make(
  AsyncResult.success<PullRequestStack | null, PullRequestError>(null),
);
const pullRequestStackAnswered = Atom.make(true);

export const pullRequestStackAtom = Object.assign(
  (_target: EnvironmentQueryTarget<PullRequestRef>) => noPullRequestStack,
  { answered: (_target: EnvironmentQueryTarget<PullRequestRef>) => pullRequestStackAnswered },
);

export interface EnvironmentQueryTarget<Input> {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
}

interface EnvironmentQueryError {
  readonly environmentId: EnvironmentId;
  readonly message: string;
}

interface MergedEnvironmentQueryView<Input, A> {
  readonly observations: ReadonlyArray<readonly [EnvironmentId, A, number]>;
  readonly values: ReadonlyArray<readonly [EnvironmentId, A]>;
  readonly error: EnvironmentQueryError | null;
  /** Targets whose latest read failed, even when an earlier answer is still shown. */
  readonly failed: ReadonlyArray<EnvironmentQueryTarget<Input>>;
  readonly isPending: boolean;
}

const failedListObservedAt = new WeakMap<object, number>();
const isUnavailableList = Schema.is(PullRequestUnavailableError);
const isFailedList = Schema.is(PullRequestOperationError);

export function observeFailedPullRequestList(
  result: AsyncResult.Failure<PullRequestListResult, unknown>,
): { readonly value: PullRequestListResult; readonly observedAt: number } | undefined {
  if (result.waiting) return undefined;
  const error = Option.getOrNull(Cause.findErrorOption(result.cause));
  if ((!isUnavailableList(error) && !isFailedList(error)) || error.listResult === undefined) {
    return undefined;
  }
  let observedAt = failedListObservedAt.get(result.cause);
  if (observedAt === undefined) {
    observedAt = Date.now();
    failedListObservedAt.set(result.cause, observedAt);
  }
  return { value: error.listResult, observedAt };
}

// Use one derived atom for variable fan-out; unreachable environments must not hide other rows.
function createMergedEnvironmentQuery<Input, A>(
  label: string,
  atomFor: (
    target: EnvironmentQueryTarget<Input>,
  ) => Atom.Atom<AsyncResult.AsyncResult<A, unknown>>,
  observeFailure?: (
    result: AsyncResult.Failure<A, unknown>,
  ) => { readonly value: A; readonly observedAt: number } | undefined,
) {
  const family = Atom.family((key: string) =>
    Atom.make((get): MergedEnvironmentQueryView<Input, A> => {
      const targets = JSON.parse(key) as ReadonlyArray<EnvironmentQueryTarget<Input>>;
      const values: Array<readonly [EnvironmentId, A]> = [];
      const observations: Array<readonly [EnvironmentId, A, number]> = [];
      const pendingEnvironments = new Set<EnvironmentId>();
      const failed: Array<EnvironmentQueryTarget<Input>> = [];
      let error: EnvironmentQueryError | null = null;
      let isPending = false;
      for (const target of targets) {
        const result = get(atomFor(target));
        isPending ||= result.waiting;
        if (result.waiting) pendingEnvironments.add(target.environmentId);
        if (result._tag === "Failure" && error === null) {
          error = {
            environmentId: target.environmentId,
            message: formatEnvironmentQueryError(result.cause),
          };
        }
        const value = AsyncResult.getOrElse(result, () => null);
        if (value !== null) values.push([target.environmentId, value]);
        if (result._tag === "Failure") failed.push(target);
        if (result._tag === "Success") {
          observations.push([target.environmentId, result.value, result.timestamp]);
        } else if (result._tag === "Failure") {
          const observation = observeFailure?.(result);
          if (observation !== undefined) {
            observations.push([target.environmentId, observation.value, observation.observedAt]);
          }
        }
      }
      return {
        values,
        error,
        failed,
        isPending,
        // Another batch can still find a readable checkout on this environment.
        observations: observations.filter(
          ([environmentId]) => !pendingEnvironments.has(environmentId),
        ),
      };
    }).pipe(Atom.withLabel(`${label}:${key}`)),
  );
  const empty = Atom.make<MergedEnvironmentQueryView<Input, A>>({
    observations: [],
    values: [],
    error: null,
    failed: [],
    isPending: false,
  }).pipe(Atom.withLabel(`${label}:empty`));
  return function useMergedQuery(targets: ReadonlyArray<EnvironmentQueryTarget<Input>>) {
    const key = JSON.stringify(targets);
    const view = useAtomValue(targets.length === 0 ? empty : family(key));
    const refresh = (override?: ReadonlyArray<EnvironmentQueryTarget<Input>>) => {
      const refreshTargets =
        override ?? (JSON.parse(key) as ReadonlyArray<EnvironmentQueryTarget<Input>>);
      for (const atom of new Set(refreshTargets.map(atomFor))) {
        appAtomRegistry.refresh(atom);
      }
    };
    // Retry reloads only failed environments, so a read still in flight elsewhere is not restarted.
    const retry = () => {
      for (const atom of new Set(
        (JSON.parse(key) as ReadonlyArray<EnvironmentQueryTarget<Input>>).map(atomFor),
      )) {
        const result = appAtomRegistry.get(atom);
        if (result._tag === "Failure" && !result.waiting) appAtomRegistry.refresh(atom);
      }
    };
    return { ...view, refresh, retry };
  };
}

const usePullRequestHostListsQuery = createMergedEnvironmentQuery(
  "web-pull-requests:host-list",
  (target: EnvironmentQueryTarget<PullRequestListInput>) =>
    pullRequestHostAnswer(pullRequestEnvironment.list(target)),
  observeFailedPullRequestList,
);

const usePullRequestListsQuery = createMergedEnvironmentQuery(
  "web-pull-requests:list",
  (target: EnvironmentQueryTarget<PullRequestListInput>) => pullRequestEnvironment.list(target),
  observeFailedPullRequestList,
);

const usePullRequestStatsQuery = createMergedEnvironmentQuery(
  "web-pull-requests:list-stats",
  pullRequestEnvironment.listStats,
);

const usePullRequestFilterOptionsQuery = createMergedEnvironmentQuery(
  "web-pull-requests:filter-options",
  pullRequestEnvironment.filterOptions,
);

const usePullRequestTurnRefreshQuery = createMergedEnvironmentQuery(
  "web-pull-requests:turn-refreshes",
  ({ environmentId }: EnvironmentQueryTarget<Readonly<Record<string, never>>>) =>
    pullRequestEnvironment.refreshes({ environmentId, input: {} }),
);

export function usePullRequestTurnRefreshes(
  environmentIds: ReadonlyArray<EnvironmentId>,
): ReadonlyArray<readonly [EnvironmentId, number]> {
  return usePullRequestTurnRefreshQuery(
    environmentIds.map((environmentId) => ({ environmentId, input: {} })),
  ).values;
}

export function usePullRequestTurnRefresh(environmentId: EnvironmentId): number | null {
  const result = useAtomValue(pullRequestEnvironment.refreshes({ environmentId, input: {} }));
  return AsyncResult.getOrElse(result, () => null);
}

export interface MergedPullRequestListView {
  readonly data: MergedPullRequestList | null;
  readonly error: EnvironmentQueryError | null;
  readonly failed: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>>;
  readonly isPending: boolean;
  readonly observations: ReadonlyArray<readonly [EnvironmentId, PullRequestListResult, number]>;
  readonly refresh: (targets?: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>>) => void;
  readonly retry: () => void;
}

function firstAgentTargets<Input>(
  targets: ReadonlyArray<EnvironmentQueryTarget<Input>>,
): ReadonlyArray<EnvironmentQueryTarget<Input>> {
  const first = targets[0]?.environmentId;
  return targets.filter((target) => target.environmentId === first);
}

// Merge inside each hook: the React Compiler memoizes it on `query.values` only there, and
// PullRequestsPage sets state when the merged list's identity changes.
export function usePullRequestList(
  targets: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>>,
): MergedPullRequestListView {
  const query = usePullRequestListsQuery(firstAgentTargets(targets));
  const data = mergePullRequestLists(query.values);
  return {
    data,
    error: query.error,
    failed: query.failed,
    isPending: query.isPending,
    observations: query.observations,
    refresh: query.refresh,
    retry: query.retry,
  };
}

export function usePullRequestHostList(
  targets: ReadonlyArray<EnvironmentQueryTarget<PullRequestListInput>>,
): MergedPullRequestListView {
  const query = usePullRequestHostListsQuery(firstAgentTargets(targets));
  const data = mergePullRequestLists(query.values);
  return {
    data,
    error: query.error,
    failed: query.failed,
    isPending: query.isPending,
    observations: query.observations,
    refresh: query.refresh,
    retry: query.retry,
  };
}

export function usePullRequestListStats(
  targets: ReadonlyArray<EnvironmentQueryTarget<PullRequestListStatsInput>>,
): {
  readonly stats: ReadonlyArray<EnvironmentPullRequestStat> | null;
  readonly isPending: boolean;
  readonly refresh: (
    targets?: ReadonlyArray<EnvironmentQueryTarget<PullRequestListStatsInput>>,
  ) => void;
} {
  const query = usePullRequestStatsQuery(targets);
  const stats =
    query.values.length === 0
      ? null
      : query.values.flatMap(([environmentId, result]) =>
          result.stats.map((stat) => ({ ...stat, environmentId })),
        );
  return { stats, isPending: query.isPending, refresh: query.refresh };
}

export function usePullRequestFilterOptions(
  targets: ReadonlyArray<EnvironmentQueryTarget<PullRequestFilterOptionsInput>>,
) {
  const query = usePullRequestFilterOptionsQuery(targets);
  return {
    labels: query.values.flatMap(([, options]) => options.labels),
    authors: query.values.flatMap(([, options]) => options.authors),
    references: query.values.flatMap(([, options]) => options.references),
    error: query.error,
    isPending: query.isPending,
  };
}
