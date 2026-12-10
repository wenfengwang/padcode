import type { Session } from "@paddockai/client";
import {
  ProjectId,
  ProviderInstanceId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2ArchivedShellSnapshot,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ShellThreadStatus,
  type OrchestrationV2ThreadShell,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { stampTime } from "./paddockTimeline.ts";

/**
 * Thread attributes in session metadata, as strings (a removed key is unset): title; archived
 * "true"; pinned and settled as ISO times; pinOrder and activeOrder keys; snoozedUntil as an ISO
 * time; tags as a JSON array; prUrl as the linked pull request's web URL (the Padcode API tracks it).
 */
export type SessionMetadataPatch = Readonly<Record<string, string | null>>;

export const sessionMetadataPatch = {
  rename: (title: string): SessionMetadataPatch => ({ title }),
  archive: (): SessionMetadataPatch => ({ archived: "true" }),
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
};

function metadataText(session: Session, key: string): string | null {
  const value = session.metadata[key];
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

function metadataTime(session: Session, key: string): DateTime.Utc | null {
  const value = metadataText(session, key);
  return value === null || Number.isNaN(Date.parse(value)) ? null : DateTime.makeUnsafe(value);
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

function shellStatus(session: Session): OrchestrationV2ShellThreadStatus {
  if (session.summary.running) return "running";
  switch (session.summary.lastTurn?.state) {
    case undefined:
      return "idle";
    case "running":
      return "running";
    case "completed":
      return "completed";
    case "failed":
      return "failed";
    case "stopped":
    case "interrupted":
    case "killed":
    case "unknown":
      return "interrupted";
  }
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
 * A Paddock session as the T3 thread shell the thread view and lists read: the session is the
 * thread, its agent is the environment (and the project slot), its metadata carries the thread
 * attributes and its summary the status.
 */
export function paddockThreadShell(session: Session): OrchestrationV2ThreadShell {
  const id = ThreadId.make(session.id);
  const createdAt = DateTime.makeUnsafe(session.createdAt);
  const updatedAt = DateTime.makeUnsafe(session.summary.lastActivityAt);
  const lastTurn = session.summary.lastTurn;
  const instanceId = ProviderInstanceId.make(session.harness);
  const question = session.summary.pendingQuestions[0];
  const settledAt = settledSince(session);
  return {
    createdBy: "user",
    creationSource: "web",
    id,
    projectId: ProjectId.make(session.agentId),
    title: metadataText(session, "title") ?? "",
    providerInstanceId: instanceId,
    modelSelection: {
      instanceId,
      model: session.config.model ?? session.harness,
      ...(session.config.effort
        ? { options: [{ id: PADDOCK_EFFORT_OPTION_ID, value: session.config.effort }] }
        : {}),
    },
    runtimeMode: paddockRuntimeMode(session.config.permissionMode),
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
    forkedFrom: null,
    activeProviderThreadId: null,
    latestRunId: lastTurn ? RunId.make(lastTurn.id) : null,
    latestRunStartedAt: lastTurn ? stampTime(lastTurn.startedAt) : null,
    latestRunCompletedAt: lastTurn?.endedAt ? stampTime(lastTurn.endedAt) : null,
    activeRunId: session.summary.running && lastTurn ? RunId.make(lastTurn.id) : null,
    status: shellStatus(session),
    lastError: lastTurn?.state === "failed" ? lastTurn.reason : null,
    pendingRuntimeRequest: question
      ? { id: RuntimeRequestId.make(question.id), kind: "user_input", createdAt: updatedAt }
      : null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    pendingBackgroundTasks: [],
    providerInstanceHistory: [instanceId],
    itemCount: 0,
    visibleItemCount: 0,
    createdAt,
    updatedAt,
    archivedAt: metadataText(session, "archived") === "true" ? updatedAt : null,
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

/**
 * An agent's sessions as its shell snapshot: no projects, archived threads apart. `visitedAt`
 * gives a session's visit watermark (the user's read state) as the shell's `lastVisitedAt`.
 */
export function paddockShellSnapshot(
  sessions: ReadonlyArray<Session>,
  visitedAt?: (sessionId: string) => string | null,
): OrchestrationV2ShellSnapshot {
  const threads: OrchestrationV2ThreadShell[] = [];
  const archivedThreads: OrchestrationV2ThreadShell[] = [];
  for (const session of sessions) {
    if (session.deleted) continue;
    const visited = visitedAt?.(session.id);
    const shell =
      visited === undefined
        ? paddockThreadShell(session)
        : {
            ...paddockThreadShell(session),
            lastVisitedAt: visited === null ? null : DateTime.makeUnsafe(visited),
          };
    (shell.archivedAt === null ? threads : archivedThreads).push(shell);
  }
  return { schemaVersion: 1, snapshotSequence: 0, threads, archivedThreads, projects: [] };
}

export function paddockArchivedShellSnapshot(
  sessions: ReadonlyArray<Session>,
): OrchestrationV2ArchivedShellSnapshot {
  const { archivedThreads } = paddockShellSnapshot(sessions);
  return { schemaVersion: 1, snapshotSequence: 0, threads: archivedThreads, projects: [] };
}

/** The most agents one project session list or watch takes (Paddock's limit). */
export const PADDOCK_MAX_LIST_AGENTS = 100;

/** A project session list split by agent: every agent asked for gets a list, others are left out. */
export function paddockSessionsByAgent(
  agentIds: ReadonlyArray<string>,
  sessions: ReadonlyArray<Session>,
): ReadonlyMap<string, ReadonlyArray<Session>> {
  const byAgent = new Map<string, Array<Session>>(agentIds.map((agentId) => [agentId, []]));
  for (const session of sessions) byAgent.get(session.agentId)?.push(session);
  return byAgent;
}
