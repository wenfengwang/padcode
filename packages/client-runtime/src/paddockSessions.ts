import type { LiveFacts, PaddockClient, Session, Turn } from "@paddockai/client";
import {
  IsoDateTime,
  IssueTrackerKind,
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  ThreadIssueLinkSource,
  threadIssueKeysEqual,
  TrimmedNonEmptyString,
  type EnvironmentId,
  type OrchestrationV2ArchivedShellSnapshot,
  type ModelSelection,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderFailureClass,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadShell,
  type RuntimeMode,
  type IssueLinkedThreadsResult,
  type ThreadIssueKey,
  type ThreadIssueLink,
  type ThreadPullRequestLink,
  type ThreadPullRequestSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Schema from "effect/Schema";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { mFallback, msg, type M, type Msg } from "gt-i18n";

import { agentFolderPath } from "./agentFiles.ts";
import { paddockFailureClass, stampTime } from "./paddockTimeline.ts";
import { sourceControlClients } from "./sourceControlClients.ts";

/**
 * Thread attributes in session metadata, as strings (a removed key is unset): title, archived (ISO
 * time of archiving; legacy "true"), pinned, settled, pinOrder, activeOrder, snoozedUntil, tags (JSON
 * array), prUrl (linked pull request), issues (JSON array of PaddockIssueLink), branch (as last known
 * to Padcode) and worktreeOf (the project folder a worktree session's cwd was made from).
 */
export type SessionMetadataPatch = Readonly<Record<string, string | null>>;

export const sessionMetadataPatch = {
  rename: (title: string): SessionMetadataPatch => ({ title }),
  archive: (now: string): SessionMetadataPatch => ({ archived: now }),
  unarchive: (): SessionMetadataPatch => ({ archived: null }),
  settle: (now: string): SessionMetadataPatch => ({ settled: now, snoozedUntil: null }),
  unsettle: (): SessionMetadataPatch => ({ settled: null }),
  snooze: (snoozedUntil: string): SessionMetadataPatch => ({ snoozedUntil }),
  unsnooze: (): SessionMetadataPatch => ({ snoozedUntil: null }),
  pin: (now: string, orderKey: string | null): SessionMetadataPatch => ({
    pinned: now,
    pinOrder: orderKey,
    settled: null,
    snoozedUntil: null,
  }),
  unpin: (): SessionMetadataPatch => ({ pinned: null, pinOrder: null }),
  reorderPin: (orderKey: string): SessionMetadataPatch => ({ pinOrder: orderKey }),
  reorderActive: (orderKey: string): SessionMetadataPatch => ({ activeOrder: orderKey }),
  linkPullRequest: (url: string): SessionMetadataPatch => ({ prUrl: url }),
  unlinkPullRequest: (): SessionMetadataPatch => ({ prUrl: null }),
  branch: (branch: string): SessionMetadataPatch => ({ branch }),
  worktree: (projectFolder: string, branch: string | null): SessionMetadataPatch => ({
    worktreeOf: projectFolder,
    branch,
  }),
  linkIssue: (session: Session, link: PaddockIssueLink): SessionMetadataPatch => ({
    issues: JSON.stringify([
      ...paddockSessionIssues(session).filter((entry) => !threadIssueKeysEqual(entry, link)),
      link,
    ]),
  }),
  unlinkIssue: (session: Session, key: ThreadIssueKey): SessionMetadataPatch => {
    const issues = paddockSessionIssues(session).filter(
      (entry) => !threadIssueKeysEqual(entry, key),
    );
    return { issues: issues.length === 0 ? null : JSON.stringify(issues) };
  },
};

/** An issue linked to a session, as `metadata.issues` holds it: a thread issue link without its project. */
export const PaddockIssueLink = Schema.Struct({
  tracker: IssueTrackerKind,
  host: TrimmedNonEmptyString,
  scope: TrimmedNonEmptyString,
  key: TrimmedNonEmptyString,
  url: TrimmedNonEmptyString,
  displayKey: Schema.optional(TrimmedNonEmptyString),
  title: Schema.optional(TrimmedNonEmptyString),
  source: ThreadIssueLinkSource,
  linkedAt: IsoDateTime,
});
export type PaddockIssueLink = typeof PaddockIssueLink.Type;

const decodeIssueLink = Schema.decodeUnknownOption(PaddockIssueLink);

/** The issues linked to a session (`metadata.issues`); entries that do not decode are left out. */
export function paddockSessionIssues(session: Session): ReadonlyArray<PaddockIssueLink> {
  const value = metadataText(session, "issues");
  if (value === null) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) return [];
    return parsed.flatMap((entry) => {
      const link = decodeIssueLink(entry);
      return link._tag === "Some" ? [link.value] : [];
    });
  } catch {
    return [];
  }
}

/**
 * The Padcode API's tracked state of a session's linked pull request (`GET /github/pr-status`,
 * `github.pr.status` events).
 */
export interface PaddockPullRequestStatus {
  readonly sessionId: string;
  readonly url: string;
  readonly title: string;
  readonly state: "open" | "closed" | "merged";
  readonly draft: boolean;
  readonly headBranch: string;
  readonly baseBranch: string;
  readonly checks: "passing" | "failing" | "pending" | null;
  readonly review: "approved" | "changes_requested" | "review_required" | null;
  readonly mergeable: "mergeable" | "conflicting" | "unknown";
  readonly updatedAt: string | null;
  readonly closedAt: string | null;
  readonly syncedAt: string;
}

const REVIEW_DECISIONS = {
  approved: "approved",
  changes_requested: "changes-requested",
  review_required: "review-required",
} as const;

function pullRequestSnapshot(status: PaddockPullRequestStatus): ThreadPullRequestSnapshot | null {
  const title = status.title.trim();
  const headBranch = status.headBranch.trim();
  const baseBranch = status.baseBranch.trim();
  if (title === "" || headBranch === "" || baseBranch === "") return null;
  return {
    state: status.state,
    title,
    headBranch,
    baseBranch,
    isDraft: status.draft,
    updatedAt: status.updatedAt,
    syncedAt: status.syncedAt,
    closedAt: status.state === "closed" ? status.closedAt : null,
    mergedAt: status.state === "merged" ? status.closedAt : null,
    reviewDecision: status.review === null ? null : REVIEW_DECISIONS[status.review],
    checksState: status.checks,
    mergeability: status.mergeable,
  };
}

/**
 * The pull request a session links (`metadata.prUrl`) as the shell's one pull request link, with
 * the tracked status as its snapshot when the tracker has read that same URL.
 */
export function paddockPullRequestLink(
  session: Session,
  status: PaddockPullRequestStatus | null | undefined,
): ThreadPullRequestLink | null {
  const url = metadataText(session, "prUrl")?.trim() ?? null;
  if (url === null) return null;
  const link = sourceControlClients.parseChangeRequestUrl(url)?.link;
  if (link === undefined) return null;
  const tracked = status !== null && status !== undefined && status.url.trim() === url;
  return {
    host: link.host,
    repository: link.repository,
    number: link.number,
    url,
    source: "manual",
    linkedAt: session.createdAt,
    snapshot: tracked ? pullRequestSnapshot(status) : null,
    stack: null,
  };
}

function shellIssues(session: Session, projectId: ProjectId): ReadonlyArray<ThreadIssueLink> {
  return paddockSessionIssues(session).map(({ displayKey, title, ...link }) => ({
    ...link,
    projectId,
    displayKey: displayKey ?? link.key,
    title: title ?? displayKey ?? link.key,
  }));
}

/** The threads an issue is linked to (their `issues`), most recently active first. */
export function paddockIssueLinkedThreads(
  shells: ReadonlyArray<OrchestrationV2ThreadShell>,
  issue: ThreadIssueKey,
): IssueLinkedThreadsResult["threads"] {
  return shells
    .filter((shell) => (shell.issues ?? []).some((link) => threadIssueKeysEqual(link, issue)))
    .sort(
      (left, right) =>
        DateTime.toEpochMillis(right.updatedAt) - DateTime.toEpochMillis(left.updatedAt),
    )
    .map((shell) => ({
      id: shell.id,
      projectId: shell.projectId,
      title: shell.title,
      archivedAt: shell.archivedAt === null ? null : DateTime.formatIso(shell.archivedAt),
      settled: shell.settledOverride === "settled",
    }));
}

/**
 * Keeps `metadata.branch` of loaded sessions in step with the branch git reports for a checkout:
 * each loaded session of the agent whose folder is that checkout and whose branch differs gets the
 * new one, written once until the session list shows it. Detached HEAD (no branch) changes nothing.
 */
export function createSessionBranchSync(options: {
  readonly sessions: (environmentId: EnvironmentId) => ReadonlyArray<Session> | null;
  readonly update: (sessionId: string, patch: SessionMetadataPatch) => Promise<unknown>;
}) {
  const writing = new Map<string, string>();
  return (environmentId: EnvironmentId, cwd: string, branch: string | null) => {
    if (branch === null || branch.trim() === "") return;
    for (const session of options.sessions(environmentId) ?? []) {
      if (session.deleted || agentFolderPath(session.cwd) !== cwd) continue;
      if (metadataText(session, "branch") === branch) {
        writing.delete(session.id);
        continue;
      }
      if (writing.get(session.id) === branch) continue;
      writing.set(session.id, branch);
      options.update(session.id, sessionMetadataPatch.branch(branch)).then(
        () => undefined,
        () => {
          if (writing.get(session.id) === branch) writing.delete(session.id);
        },
      );
    }
  };
}

function metadataText(session: Session, key: string): string | null {
  const value = session.metadata[key];
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function metadataTime(session: Session, key: string): DateTime.Utc | null {
  const value = metadataText(session, key);
  return value === null || Number.isNaN(Date.parse(value)) ? null : DateTime.makeUnsafe(value);
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;

/** When a session was archived, from metadata `archived`; the legacy "true" gives `fallback`. */
export function paddockArchivedAt(value: unknown, fallback: string): string | null {
  if (value === "true") return fallback;
  return typeof value === "string" && ISO_TIME.test(value) && !Number.isNaN(Date.parse(value))
    ? value
    : null;
}

function archivedSince(session: Session): DateTime.Utc | null {
  const at = paddockArchivedAt(session.metadata.archived, session.summary.lastActivityAt);
  return at === null ? null : DateTime.makeUnsafe(at);
}

function metadataTags(session: Session): ReadonlyArray<string> {
  const value = metadataText(session, "tags");
  if (value === null) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((tag): tag is string => typeof tag === "string")
      : [];
  } catch {
    return [];
  }
}

function settledSince(session: Session): DateTime.Utc | null {
  const settledAt = metadataTime(session, "settled");
  if (settledAt === null || session.summary.running) return null;
  const lastTurn = session.summary.lastTurn;
  return lastTurn &&
    DateTime.toEpochMillis(stampTime(lastTurn.startedAt)) > DateTime.toEpochMillis(settledAt)
    ? null
    : settledAt;
}

type SessionLastTurn = NonNullable<Session["summary"]["lastTurn"]>;

const ENDED_ON_PURPOSE: ReadonlySet<string> = new Set([
  "stopped",
  "superseded",
  "rolled_back",
  "session_deleted",
]);

function stoppedTurn(turn: SessionLastTurn): boolean {
  return turn.state === "stopped" || (turn.state === "killed" && ENDED_ON_PURPOSE.has(turn.reason));
}

function shellStatus(session: Session): OrchestrationV2ShellThreadStatus {
  if (session.summary.running) return "running";
  const lastTurn = session.summary.lastTurn;
  if (lastTurn === null) return "idle";
  if (lastTurn.state === "running") return "running";
  if (lastTurn.state === "completed") return "completed";
  return stoppedTurn(lastTurn) ? "interrupted" : "failed";
}

const TURN_FAILURE_LABELS: Readonly<Record<string, string | Msg>> = {
  model_unavailable: msg("Model unavailable"),
  rate_limited: msg("Usage limit reached"),
  auth_failed: msg("The model provider rejected the credentials"),
  context_too_long: msg("Conversation too long for the model"),
  harness_failed: msg("Agent failed"),
};

function turnFailure(
  session: Session,
  resolve: M,
): {
  readonly lastError: string;
  readonly lastErrorClass: OrchestrationV2ProviderFailureClass;
  readonly lastErrorCode: string;
} | null {
  const turn = session.summary.lastTurn;
  if (session.summary.running || turn === null) return null;
  if (turn.state === "running" || turn.state === "completed" || stoppedTurn(turn)) return null;
  if (turn.state === "failed") {
    return {
      lastError: resolve(TURN_FAILURE_LABELS[turn.reason] ?? msg("Turn failed")),
      lastErrorClass: paddockFailureClass(turn.reason),
      lastErrorCode: turn.reason,
    };
  }
  return {
    lastError: resolve(msg("Turn interrupted")),
    lastErrorClass: "transport_error",
    lastErrorCode: turn.reason ?? turn.state,
  };
}

/**
 * A session's running background work as the shell's pending tasks, from the counts its summary
 * carries: each child thread is a subagent, each task a background command (the summary does not
 * tell a task's kind; Claude Code's background Bash is the common one). An unknown count adds none.
 */
export function paddockBackgroundWork(
  session: Session,
): ReadonlyArray<OrchestrationV2PendingBackgroundTask> {
  const { threads, tasks } = session.summary.background;
  return [
    ...Array.from({ length: threads ?? 0 }, (_, index) => ({
      taskId: `${session.id}:thread:${index}`,
      kind: "subagent" as const,
    })),
    ...Array.from({ length: tasks ?? 0 }, (_, index) => ({
      taskId: `${session.id}:task:${index}`,
      kind: "command" as const,
    })),
  ];
}

/** The model option a Paddock session's effort is carried in. */
export const PADDOCK_EFFORT_OPTION_ID = "effort";

/**
 * A Paddock permission mode as the T3 runtime mode that carries it: bypass = full-access,
 * auto = auto, workspace = auto-accept-edits. A session without one runs in bypass.
 */
export function paddockRuntimeMode(mode: Session["config"]["permissionMode"]): RuntimeMode {
  switch (mode) {
    case "auto":
      return "auto";
    case "workspace":
      return "auto-accept-edits";
    default:
      return "full-access";
  }
}

/**
 * Whether a shell's model selection is the session's default: no model set on the session and
 * none reported by its harness. The shell then carries the harness id as its model.
 */
export function paddockModelIsDefault(selection: Pick<ModelSelection, "instanceId" | "model">) {
  return selection.model === selection.instanceId;
}

/**
 * A Paddock session as the T3 thread shell: the agent is the environment, metadata the thread
 * attributes, the summary the status and last turn. The model is the harness-reported one
 * (`live`, open session only), else the session's, else the default (paddockModelIsDefault).
 */
export function paddockThreadShell(
  session: Session,
  questionAskedAt?: ReadonlyMap<string, string>,
  live?: Pick<LiveFacts, "model"> | null,
  resolve: M = mFallback,
  pullRequestStatus?: PaddockPullRequestStatus | null,
): OrchestrationV2ThreadShell {
  const id = ThreadId.make(session.id);
  const createdAt = DateTime.makeUnsafe(session.createdAt);
  const updatedAt = DateTime.makeUnsafe(session.summary.lastActivityAt);
  const lastTurn = session.summary.lastTurn;
  const instanceId = ProviderInstanceId.make(session.harness);
  const question = session.summary.pendingQuestions[0];
  const settledAt = settledSince(session);
  const failure = turnFailure(session, resolve);
  const worktreeOf = metadataText(session, "worktreeOf");
  const projectId = ProjectId.make(agentFolderPath(worktreeOf ?? session.cwd));
  const pullRequest = paddockPullRequestLink(session, pullRequestStatus);
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId,
    title: metadataText(session, "title") || UNTITLED_THREAD_TITLE,
    providerInstanceId: instanceId,
    modelSelection: {
      instanceId,
      model: live?.model ?? session.config.model ?? session.harness,
      ...(session.config.effort
        ? { options: [{ id: PADDOCK_EFFORT_OPTION_ID, value: session.config.effort }] }
        : {}),
    },
    runtimeMode: paddockRuntimeMode(session.config.permissionMode),
    interactionMode: "default",
    branch: metadataText(session, "branch"),
    worktreePath: worktreeOf === null ? null : agentFolderPath(session.cwd),
    linkedPullRequest:
      pullRequest === null
        ? null
        : {
            projectId,
            repository: pullRequest.repository,
            number: pullRequest.number,
            url: pullRequest.url,
          },
    pullRequests: pullRequest === null ? [] : [pullRequest],
    issues: shellIssues(session, projectId),
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: lastTurn ? RunId.make(lastTurn.id) : null,
    latestRunStartedAt: lastTurn ? stampTime(lastTurn.startedAt) : null,
    latestRunCompletedAt: lastTurn?.endedAt ? stampTime(lastTurn.endedAt) : null,
    latestRunStopRequested: lastTurn !== null && stoppedTurn(lastTurn),
    activeRunId: session.summary.running && lastTurn ? RunId.make(lastTurn.id) : null,
    activityRunStartedAt:
      session.summary.running && lastTurn ? stampTime(lastTurn.startedAt) : null,
    status: shellStatus(session),
    lastError: failure?.lastError ?? null,
    lastErrorClass: failure?.lastErrorClass ?? null,
    lastErrorCode: failure?.lastErrorCode ?? null,
    pendingRuntimeRequest: question
      ? {
          id: RuntimeRequestId.make(question.id),
          kind: "user_input",
          createdAt: askedAt(questionAskedAt, question.id) ?? updatedAt,
        }
      : null,
    latestVisibleMessage: null,
    latestUserMessageAt: metadataTime(session, "latestUserMessageAt"),
    latestUserAuthoredMessageAt: metadataTime(session, "latestUserAuthoredMessageAt"),
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: paddockBackgroundWork(session),
    providerInstanceHistory: [instanceId],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt,
    updatedAt,
    archivedAt: archivedSince(session),
    settledOverride: settledAt === null ? null : "settled",
    settledAt,
    snoozedUntil: metadataTime(session, "snoozedUntil"),
    pinnedAt: metadataTime(session, "pinned"),
    pinOrderKey: metadataText(session, "pinOrder"),
    activeOrderKey: metadataText(session, "activeOrder"),
    tags: metadataTags(session),
    deletedAt: session.deleted ? updatedAt : null,
  };
}

/** The title T3 gives a thread before it has one. */
const UNTITLED_THREAD_TITLE = "New thread";

/** The `purpose` metadata of a session the 0.1 server opened to generate text, not a thread. */
const TEXT_GENERATION_PURPOSE = "text-generation";

const SESSIONS_RETRY_BASE_MS = 1_000;
const SESSIONS_RETRY_MAX_MS = 60_000;

/** How long a failed session list or page waits before it is read again, by failures so far. */
export function sessionsRetryDelayMs(failures: number): number {
  return Math.min(SESSIONS_RETRY_MAX_MS, SESSIONS_RETRY_BASE_MS * 2 ** failures);
}

/**
 * An agent's sessions as its shell snapshot: no projects, archived threads apart. By session id:
 * `visitedAt` the visit watermark, `liveModels` the harness-reported model, `pullRequestStatuses`
 * the tracked linked pull request; `questionAskedAt` gives pending question times by question id.
 */
export function paddockShellSnapshot(
  sessions: ReadonlyArray<Session>,
  visitedAt?: (sessionId: string) => string | null,
  questionAskedAt?: ReadonlyMap<string, string>,
  resolve: M = mFallback,
  liveModels?: ReadonlyMap<string, string>,
  pullRequestStatuses?: ReadonlyMap<string, PaddockPullRequestStatus>,
): OrchestrationV2ShellSnapshot {
  const threads: OrchestrationV2ThreadShell[] = [];
  const archivedThreads: OrchestrationV2ThreadShell[] = [];
  for (const session of sessions) {
    if (session.deleted || metadataText(session, "purpose") === TEXT_GENERATION_PURPOSE) continue;
    const visited = visitedAt?.(session.id);
    const liveModel = liveModels?.get(session.id);
    const live = liveModel === undefined ? null : { model: liveModel };
    const status = pullRequestStatuses?.get(session.id) ?? null;
    const shell =
      visited === undefined
        ? paddockThreadShell(session, questionAskedAt, live, resolve, status)
        : {
            ...paddockThreadShell(session, questionAskedAt, live, resolve, status),
            lastVisitedAt: visited === null ? null : DateTime.makeUnsafe(visited),
          };
    (shell.archivedAt === null ? threads : archivedThreads).push(shell);
  }
  return { schemaVersion: 1, snapshotSequence: 0, threads, archivedThreads, projects: [] };
}

export function paddockArchivedShellSnapshot(
  sessions: ReadonlyArray<Session>,
  resolve: M = mFallback,
): OrchestrationV2ArchivedShellSnapshot {
  const { archivedThreads } = paddockShellSnapshot(sessions, undefined, undefined, resolve);
  return { schemaVersion: 1, snapshotSequence: 0, threads: archivedThreads, projects: [] };
}

function askedAt(known: ReadonlyMap<string, string> | undefined, questionId: string) {
  const at = known?.get(questionId);
  return at === undefined ? null : DateTime.makeUnsafe(at);
}

/** When a question was asked: the `at` of its question item in the turn that asked it. */
export function paddockQuestionAskedAt(
  turn: Pick<Turn, "items">,
  questionId: string,
): string | null {
  const item = turn.items.find((entry) => entry.id === questionId);
  return item === undefined ? null : DateTime.formatIso(stampTime(item.at));
}

/** The pending questions of these sessions whose time is not known yet, in the order asked. */
export function paddockUntimedQuestions(
  sessions: ReadonlyArray<Session>,
  known: ReadonlyMap<string, string>,
): ReadonlyArray<{ readonly sessionId: string; readonly turnId: string; readonly id: string }> {
  return sessions.flatMap((session) =>
    session.summary.pendingQuestions.flatMap((question) =>
      known.has(question.id)
        ? []
        : [{ sessionId: session.id, turnId: question.turnId, id: question.id }],
    ),
  );
}

/**
 * The times of pending questions by question id. A pending question carries none, so `read`
 * reads the turn that asked each new one once (`ses.getTurn`, which also covers a child thread's
 * turn) and keeps its question item's `at`; a question whose turn could not be read keeps the
 * session's last activity as its time.
 */
export function createPaddockQuestionTimes(client: () => PaddockClient) {
  const times = Atom.make<ReadonlyMap<string, string>>(new Map()).pipe(
    Atom.keepAlive,
    Atom.withLabel("paddock-question-times"),
  );
  const asked = new Set<string>();
  const read = (registry: AtomRegistry.AtomRegistry, sessions: ReadonlyArray<Session>) => {
    for (const question of paddockUntimedQuestions(sessions, registry.get(times))) {
      if (asked.has(question.id)) continue;
      asked.add(question.id);
      void client()
        .session(question.sessionId)
        .getTurn(question.turnId)
        .then((turn) => {
          const at = paddockQuestionAskedAt(turn, question.id);
          if (at !== null) registry.set(times, new Map(registry.get(times)).set(question.id, at));
        })
        .catch(() => undefined);
    }
  };
  return { times, read };
}
