import {
  type CreateSessionRequest,
  type CreateSessionResult,
  type LayerConfig,
  type LayerConfigInput,
  type LiveFacts,
  type PaddockClient,
  PaddockError,
  type Session,
  type SessionMessage,
  type Turn,
} from "@paddockai/client";
import {
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ArchivedShellSnapshot,
  type ModelSelection,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderFailureClass,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadShell,
  type RuntimeMode,
  type ThreadPullRequestLink,
  type ThreadPullRequestSnapshot,
} from "@t3tools/contracts";
import { linkedPullRequests, type PullRequestLink } from "@t3tools/padcode-api/contract/github";
import {
  interruptedTurnContinues,
  paddockSessionName,
  turnFailureLabel,
} from "@t3tools/padcode-api/contract/threadAlerts";
import { TEXT_GENERATION_PURPOSE } from "@t3tools/padcode-api/contract/threads";
import { draftModelPickMatchesThread } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import { Atom, type AtomRegistry } from "effect/reactivity";
import { mFallback, msg, type M } from "gt-i18n";

import { agentFolderPath, agentSessionCwd } from "./agentFiles.ts";
import { UNTITLED_SESSION_TITLE } from "./operations/threadTitle.ts";
import {
  sessionVisitWatermark,
  type SessionListUpdate,
  type SessionReadState,
} from "./padcodeReadState.ts";
import { BACKGROUND_TASK_KIND, paddockFailureClass, stampTime } from "./paddockTimeline.ts";
import { sourceControlClients } from "./sourceControlClients.ts";
import {
  resolveThreadCurrentPullRequestLink,
  threadPullRequestMetadataKey,
} from "./threadPullRequests.ts";

/**
 * Shared thread attributes in session metadata, a removed key unset: title; archived (ISO time,
 * legacy "true"); tags (JSON array); one key per linked pull request (`threadPullRequestMetadataKey`);
 * branch; worktreeOf (project folder of a worktree cwd); clearedFrom (the session `/clear` began it).
 */
export type SessionMetadataPatch = Readonly<Record<string, string | PullRequestLink | null>>;

function pullRequestLinkMetadata(
  url: string,
  source: PullRequestLink["source"],
  now: string,
): { readonly key: string; readonly link: PullRequestLink } | null {
  const parsed = sourceControlClients.parseChangeRequestUrl(url)?.link;
  return parsed === undefined
    ? null
    : {
        key: threadPullRequestMetadataKey({ ...parsed, url }),
        link: { url, source, linkedAt: now },
      };
}

export const sessionMetadataPatch = {
  rename: (title: string): SessionMetadataPatch => ({ title }),
  archive: (now: string): SessionMetadataPatch => ({ archived: now }),
  unarchive: (): SessionMetadataPatch => ({ archived: null }),
  linkPullRequest: (
    url: string,
    source: PullRequestLink["source"],
    now: string,
  ): SessionMetadataPatch | null => {
    const linked = pullRequestLinkMetadata(url, source, now);
    return linked === null ? null : { [linked.key]: linked.link };
  },
  replacePullRequest: (key: string, url: string, now: string): SessionMetadataPatch | null => {
    const linked = pullRequestLinkMetadata(url, "manual", now);
    return linked === null ? null : { [key]: null, [linked.key]: linked.link };
  },
  unlinkPullRequest: (key: string): SessionMetadataPatch => ({ [key]: null }),
  branch: (branch: string | null): SessionMetadataPatch => ({ branch }),
};

/**
 * Where the signed-in user keeps a session in their own list, written to their read state; other
 * members keep theirs. Bringing it back records `unsettled`, so auto-settle leaves it until it runs.
 */
export const sessionListPatch = {
  settle: (): SessionListUpdate => ({ settled: true, snoozedUntil: null }),
  unsettle: (): SessionListUpdate => ({ settled: false, unsettled: true }),
  snooze: (snoozedUntil: string): SessionListUpdate => ({ snoozedUntil }),
  unsnooze: (): SessionListUpdate => ({ snoozedUntil: null, unsettled: true }),
  pin: (orderKey: string | null): SessionListUpdate => ({
    pinned: true,
    pinOrder: orderKey,
    settled: false,
    snoozedUntil: null,
    unsettled: true,
  }),
  unpin: (): SessionListUpdate => ({ pinned: false, pinOrder: null, unsettled: true }),
  reorderPin: (orderKey: string): SessionListUpdate => ({ pinOrder: orderKey }),
  reorderActive: (orderKey: string): SessionListUpdate => ({ activeOrder: orderKey }),
  setAutoSettle: (enabled: boolean): SessionListUpdate => ({ autoSettle: enabled }),
  unarchive: (): SessionListUpdate => ({ unsettled: true }),
};

/**
 * The create of the session `/clear` starts after `session`, with its first message: same harness
 * and cwd, `layer` (the session's own config layer, not the agent's or the template's) with
 * `config` on top, and metadata.clearedFrom naming `session`. The message id is the external id.
 */
export function clearedSessionRequest(
  session: Pick<Session, "id" | "harness" | "cwd" | "metadata">,
  layer: LayerConfig | null,
  message: SessionMessage & { readonly messageId: string },
  config: LayerConfigInput = {},
): CreateSessionRequest & { readonly message: SessionMessage } {
  const cwd = session.cwd === null ? undefined : agentSessionCwd(session.cwd);
  return {
    externalId: message.messageId,
    harness: session.harness,
    ...(cwd === undefined ? {} : { cwd }),
    config: { ...(layer === null ? {} : layerConfigInput(layer)), ...config },
    metadata: {
      clearedFrom: session.id,
      ...checkoutMetadata(session, "branch"),
      ...checkoutMetadata(session, "worktreeOf"),
    },
    message,
  };
}

/**
 * The create of the session `/clear` starts after `session`. Each call sends it: the first call
 * that reads the session's own config layer builds the request, and later calls replay it as is.
 */
export function clearedSessionCreate(
  client: Pick<PaddockClient, "agent" | "session">,
  session: Pick<Session, "id" | "agentId" | "harness" | "cwd" | "metadata">,
  message: SessionMessage & { readonly messageId: string },
  config?: LayerConfigInput,
): () => Promise<CreateSessionResult> {
  let request: (CreateSessionRequest & { readonly message: SessionMessage }) | null = null;
  return async () => {
    if (request === null) {
      const layers = await client.session(session.id).config.get();
      request = clearedSessionRequest(session, layers.session, message, config);
    }
    return client.agent(session.agentId).sessions.create(request);
  };
}

function byName<E extends { readonly name: string }, I>(
  entries: ReadonlyArray<E>,
  input: (entry: E) => I,
): Record<string, I> | undefined {
  if (entries.length === 0) return undefined;
  return Object.fromEntries(entries.map((entry) => [entry.name, input(entry)]));
}

function layerConfigInput(layer: LayerConfig): LayerConfigInput {
  const { model, smallModel, effort, speed, permissionMode, askUserTimeout, rules, env } = layer;
  const mcpServers = byName(layer.mcpServers, (entry) => {
    if (!("kind" in entry)) return { enabled: entry.enabled };
    return entry.kind === "stdio"
      ? {
          kind: "stdio" as const,
          command: entry.command,
          args: entry.args,
          env: entry.env,
          enabled: entry.enabled,
        }
      : { kind: "http" as const, url: entry.url, headers: entry.headers, enabled: entry.enabled };
  });
  const plugins = byName(layer.plugins, (entry) =>
    "source" in entry
      ? { source: entry.source, enabled: entry.enabled }
      : { enabled: entry.enabled },
  );
  const skills = byName(layer.skills, (entry) =>
    "files" in entry ? { files: entry.files, enabled: entry.enabled } : { enabled: entry.enabled },
  );
  const marketplaces = byName(layer.marketplaces, (entry) => ({ source: entry.source }));
  return {
    ...(model === null ? {} : { model }),
    ...(smallModel === null ? {} : { smallModel }),
    ...(effort === null ? {} : { effort }),
    ...(speed === null ? {} : { speed }),
    ...(permissionMode === null ? {} : { permissionMode }),
    ...(askUserTimeout === null ? {} : { askUserTimeout }),
    ...(rules === null ? {} : { rules }),
    ...(Object.keys(env).length === 0 ? {} : { env }),
    ...(mcpServers === undefined ? {} : { mcpServers }),
    ...(plugins === undefined ? {} : { plugins }),
    ...(skills === undefined ? {} : { skills }),
    ...(marketplaces === undefined ? {} : { marketplaces }),
  };
}

function checkoutMetadata(session: Pick<Session, "metadata">, key: "branch" | "worktreeOf") {
  const value = metadataText(session, key);
  return value === null ? {} : { [key]: value };
}

/** A session's project folder: the folder its worktree was made from, else its cwd. */
export function paddockSessionFolder(session: Pick<Session, "cwd" | "metadata">): string {
  return agentFolderPath(metadataText(session, "worktreeOf") ?? session.cwd);
}

/**
 * The worktree only `sessionId` runs in, which deleting it would leave unused: null when the
 * session is not a worktree session or another listed session (archived ones too) runs there.
 */
export function paddockOrphanedWorktree(
  sessions: ReadonlyArray<Pick<Session, "id" | "cwd" | "metadata" | "deleted">>,
  sessionId: string,
): string | null {
  const session = sessions.find((candidate) => candidate.id === sessionId);
  if (session === undefined || paddockSessionFolder(session) === agentFolderPath(session.cwd))
    return null;
  const worktree = agentFolderPath(session.cwd);
  return sessions.some(
    (other) => other.id !== sessionId && !other.deleted && agentFolderPath(other.cwd) === worktree,
  )
    ? null
    : worktree;
}

/**
 * Session.cwd and metadata of a new session in `folder`, or in `worktreePath` made from it, on
 * `branch`, linked to `pullRequest` at its `linkedAt` (the send's time).
 */
export function newSessionCheckout(input: {
  readonly folder: string | null;
  readonly worktreePath: string | null;
  readonly branch: string | null;
  readonly pullRequest?: { readonly url: string; readonly linkedAt: string };
}): { readonly cwd?: string; readonly metadata: SessionMetadataPatch } {
  const projectFolder = agentFolderPath(input.folder);
  const worktreePath = input.worktreePath === null ? null : agentFolderPath(input.worktreePath);
  const worktree = worktreePath !== projectFolder ? worktreePath : null;
  const cwd = agentSessionCwd(worktree ?? projectFolder);
  return {
    ...(cwd === undefined ? {} : { cwd }),
    metadata: {
      ...(input.branch === null ? {} : { branch: input.branch }),
      ...(worktree === null ? {} : { worktreeOf: projectFolder }),
      ...(input.pullRequest === undefined
        ? {}
        : (sessionMetadataPatch.linkPullRequest(
            input.pullRequest.url,
            "manual",
            input.pullRequest.linkedAt,
          ) ?? {})),
    },
  };
}

/** The Padcode API's tracked state of a pull request a session links. */
export interface PaddockPullRequestStatus {
  readonly sessionId: string;
  readonly key: string;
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

function paddockPullRequestLinks(
  session: Session,
  statuses: ReadonlyArray<PaddockPullRequestStatus>,
): ReadonlyArray<ThreadPullRequestLink> {
  return linkedPullRequests(session.metadata).flatMap(({ key, url, source, linkedAt }) => {
    const parsed = sourceControlClients.parseChangeRequestUrl(url)?.link;
    if (parsed === undefined || threadPullRequestMetadataKey({ ...parsed, url }) !== key) return [];
    const status = statuses.find((candidate) => candidate.key === key);
    return [
      {
        host: parsed.host,
        repository: parsed.repository,
        number: parsed.number,
        url,
        source,
        linkedAt,
        snapshot: status === undefined ? null : pullRequestSnapshot(status),
        stack: null,
      },
    ];
  });
}

/**
 * What every client shows for a failed send: refused, "Message not sent" over Paddock's reason; any
 * other failure may have reached Paddock, so "Message not confirmed" and that a resend is safe.
 */
export const PADDOCK_SEND_FAILURE_COPY = {
  refusedTitle: msg("Message not sent"),
  unknownTitle: msg("Message not confirmed"),
  unknownDescription: msg(
    "Send again to retry. If it already went through, it won't be sent twice.",
  ),
};

/** Whether Paddock certainly refused a send or create; any other failure may have reached it. */
export function paddockSendRefused(error: unknown): boolean {
  return (
    PaddockError.is(error) &&
    error.status < 500 &&
    !(error.code === "conflict" && error.reason === "request_in_progress")
  );
}

function metadataText(session: Pick<Session, "metadata">, key: string): string | null {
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

function listTime(value: string | undefined): DateTime.Utc | null {
  return value === undefined || Number.isNaN(Date.parse(value)) ? null : DateTime.makeUnsafe(value);
}

function settledSince(session: Session, readState: SessionReadState | null | undefined) {
  const settledAt = listTime(readState?.settledAt);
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

function shownLastTurn(session: Session): SessionLastTurn | null {
  const turn = session.summary.lastTurn;
  return turn?.state === "interrupted" && interruptedTurnContinues(turn.reason) ? null : turn;
}

function shellStatus(session: Session): OrchestrationV2ShellThreadStatus {
  if (session.summary.running) return "running";
  const lastTurn = shownLastTurn(session);
  if (lastTurn === null) return "idle";
  if (lastTurn.state === "running") return "running";
  if (lastTurn.state === "completed") return "completed";
  return stoppedTurn(lastTurn) ? "interrupted" : "failed";
}

function turnFailure(
  session: Session,
  resolve: M,
): {
  readonly lastError: string;
  readonly lastErrorClass: OrchestrationV2ProviderFailureClass;
  readonly lastErrorCode: string;
} | null {
  const turn = shownLastTurn(session);
  if (session.summary.running || turn === null) return null;
  if (turn.state === "running" || turn.state === "completed" || stoppedTurn(turn)) return null;
  if (turn.state === "failed") {
    return {
      lastError: turnFailureLabel(turn.reason, resolve) ?? resolve(msg("Turn failed")),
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

const BACKGROUND_WORK_KIND = {
  subagent: "subagent",
  workflow: "subagent",
  workflow_agent: "subagent",
  ...BACKGROUND_TASK_KIND,
} as const satisfies Record<
  Session["summary"]["background"][number]["kind"],
  OrchestrationV2PendingBackgroundTask["kind"]
>;

/**
 * A list's sessions, where a count of running background work that Paddock cannot tell now (null,
 * while it does not hear the sandbox) stays what the list before it said. A count it never told
 * stays null.
 */
export function keepKnownBackground(
  sessions: ReadonlyArray<Session>,
  before: ReadonlyArray<Session> | null,
): ReadonlyArray<Session> {
  const untold = (session: Session) =>
    session.summary.background.some((work) => work.running === null);
  if (before === null || !sessions.some(untold)) return sessions;
  const known = new Map(before.map((session) => [session.id, session.summary.background]));
  return sessions.map((session) => {
    const last = known.get(session.id);
    if (last === undefined || !untold(session)) return session;
    const background = session.summary.background.map((work) => {
      if (work.running !== null) return work;
      const same = last.find(({ kind, direct }) => kind === work.kind && direct === work.direct);
      return { ...work, running: same?.running ?? null };
    });
    return { ...session, summary: { ...session.summary, background } };
  });
}

/**
 * The sidebar tracks the running child threads the main thread spawned and the running tasks. A
 * count nobody knows shows none.
 */
export function paddockBackgroundWork(
  session: Session,
): ReadonlyArray<OrchestrationV2PendingBackgroundTask> {
  return session.summary.background.flatMap(({ kind, direct, running }) =>
    Array.from({ length: direct ? (running ?? 0) : 0 }, (_, index) => ({
      taskId: `${session.id}:${kind}:${index}`,
      kind: BACKGROUND_WORK_KIND[kind],
    })),
  );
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

export function sessionModelSelection(
  session: Pick<Session, "harness">,
  model: string | null,
  effort: LiveFacts["effort"],
): ModelSelection {
  return {
    instanceId: ProviderInstanceId.make(session.harness),
    model: model ?? session.harness,
    ...(effort ? { options: [{ id: PADDOCK_EFFORT_OPTION_ID, value: effort }] } : {}),
  };
}

/** Whether the session's config already carries a draft's model pick, so the draft can let it go. */
export function paddockSessionTakesModel(session: Session, pick: ModelSelection): boolean {
  return draftModelPickMatchesThread(
    pick,
    sessionModelSelection(session, session.config.model, session.config.effort),
  );
}

/**
 * A Paddock session as the T3 thread shell: the agent is the environment, metadata the shared
 * attributes, `readState` the viewer's visits and list placement, the summary the status and last
 * turn. The model is the harness-reported one (`live`, open session only), else the session's,
 * else the default (paddockModelIsDefault).
 */
export function paddockThreadShell(
  session: Session,
  questionAskedAt?: ReadonlyMap<string, string>,
  live?: { readonly model: LiveFacts["model"]; readonly effort?: LiveFacts["effort"] } | null,
  resolve: M = mFallback,
  pullRequestStatuses: ReadonlyArray<PaddockPullRequestStatus> = [],
  readState?: SessionReadState | null,
): OrchestrationV2ThreadShell {
  const id = ThreadId.make(session.id);
  const createdAt = DateTime.makeUnsafe(session.createdAt);
  const updatedAt = DateTime.makeUnsafe(session.summary.lastActivityAt);
  const lastTurn = shownLastTurn(session);
  const instanceId = ProviderInstanceId.make(session.harness);
  const question = session.summary.pendingQuestions[0];
  const settledAt = settledSince(session, readState);
  const failure = turnFailure(session, resolve);
  const folder = paddockSessionFolder(session);
  const projectId = ProjectId.make(folder);
  const pullRequests = paddockPullRequestLinks(session, pullRequestStatuses);
  const pullRequest = resolveThreadCurrentPullRequestLink(pullRequests);
  const visited = sessionVisitWatermark(readState ?? null);
  const authored = readState?.latestUserAuthoredMessageAt;
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId,
    title:
      metadataText(session, "title")?.trim() ??
      paddockSessionName(session.externalId, resolve) ??
      resolve(UNTITLED_SESSION_TITLE),
    providerInstanceId: instanceId,
    modelSelection: sessionModelSelection(
      session,
      live?.model ?? session.config.model,
      live?.model ? (live.effort ?? null) : null,
    ),
    runtimeMode: paddockRuntimeMode(session.config.permissionMode),
    interactionMode: "default",
    branch: metadataText(session, "branch"),
    worktreePath: folder === agentFolderPath(session.cwd) ? null : agentFolderPath(session.cwd),
    linkedPullRequest:
      pullRequest === null
        ? null
        : {
            projectId,
            repository: pullRequest.repository,
            number: pullRequest.number,
            url: pullRequest.url,
          },
    pullRequests,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: lastTurn ? RunId.make(lastTurn.id) : null,
    latestRunStartedAt: lastTurn ? stampTime(lastTurn.startedAt) : null,
    latestRunCompletedAt: lastTurn?.endedAt ? stampTime(lastTurn.endedAt) : null,
    latestRunStopRequested: lastTurn !== null && stoppedTurn(lastTurn),
    activeRunId: session.summary.running && lastTurn ? RunId.make(lastTurn.id) : null,
    activityRunStatus: session.summary.running ? "running" : null,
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
    latestUserAuthoredMessageAt: authored === undefined ? null : DateTime.makeUnsafe(authored),
    ...(readState === undefined
      ? {}
      : { lastVisitedAt: visited === undefined ? null : DateTime.makeUnsafe(visited) }),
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
    snoozedUntil: listTime(readState?.snoozedUntil),
    pinnedAt: listTime(readState?.pinnedAt),
    autoSettleDisabledAt: listTime(readState?.autoSettleDisabledAt),
    pinOrderKey: readState?.pinOrder ?? null,
    activeOrderKey: readState?.activeOrder ?? null,
    tags: metadataTags(session),
    deletedAt: session.deleted ? updatedAt : null,
  };
}

const SESSIONS_RETRY_BASE_MS = 1_000;
const SESSIONS_RETRY_MAX_MS = 60_000;

/** How long a failed session list or page waits before it is read again, by failures so far. */
export function sessionsRetryDelayMs(failures: number): number {
  return Math.min(SESSIONS_RETRY_MAX_MS, SESSIONS_RETRY_BASE_MS * 2 ** failures);
}

/**
 * An agent's sessions as its shell snapshot: no projects, archived threads apart. By session id:
 * `readStates` the viewer’s visits, authored messages and list placement, `liveModels` the
 * harness-reported model and `pullRequestStatuses` the tracked linked pull requests;
 * `questionAskedAt` by question id.
 */
export function paddockShellSnapshot(
  sessions: ReadonlyArray<Session>,
  readStates?: ReadonlyMap<string, SessionReadState>,
  questionAskedAt?: ReadonlyMap<string, string>,
  resolve: M = mFallback,
  liveModels?: ReadonlyMap<string, string>,
  pullRequestStatuses?: ReadonlyMap<string, ReadonlyArray<PaddockPullRequestStatus>>,
): OrchestrationV2ShellSnapshot {
  const threads: OrchestrationV2ThreadShell[] = [];
  const archivedThreads: OrchestrationV2ThreadShell[] = [];
  for (const session of sessions) {
    if (session.deleted || metadataText(session, "purpose") === TEXT_GENERATION_PURPOSE) continue;
    const readState = readStates === undefined ? undefined : (readStates.get(session.id) ?? null);
    const liveModel = liveModels?.get(session.id);
    const live = liveModel === undefined ? null : { model: liveModel };
    const statuses = pullRequestStatuses?.get(session.id);
    const shell = paddockThreadShell(session, questionAskedAt, live, resolve, statuses, readState);
    (shell.archivedAt === null ? threads : archivedThreads).push(shell);
  }
  return { schemaVersion: 1, snapshotSequence: 0, threads, archivedThreads, projects: [] };
}

export function paddockArchivedShellSnapshot(
  sessions: ReadonlyArray<Session>,
  resolve: M = mFallback,
  readStates?: ReadonlyMap<string, SessionReadState>,
): OrchestrationV2ArchivedShellSnapshot {
  const { archivedThreads } = paddockShellSnapshot(sessions, readStates, undefined, resolve);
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

/**
 * Stops a session's main turn, or with a target only that child thread or task. Unlike the
 * session scope's stop, which keeps a failure as the session's error, it rejects when the stop was
 * not taken, so the caller can say so.
 */
export async function stopPaddockSession(
  client: Pick<PaddockClient, "session">,
  sessionId: string,
  target?: { readonly threadId: string } | { readonly taskId: string },
): Promise<void> {
  await client.session(sessionId).stop(target === undefined ? {} : { target });
}
