import { useAtomValue } from "@effect/atom-react";
import { type LiveFacts, PaddockError, type Session, type Thread } from "@paddockai/client";
import type { Connection } from "@paddockai/react";
import {
  SessionScope,
  useLive,
  usePaddock,
  useSession,
  useThread,
  useTimeline,
  useTurn,
} from "@paddockai/react";
import {
  type PaddockChildThreadRef,
  type PaddockSubagentStatus,
  paddockChildThreadId,
  paddockChildThreadShell,
  paddockParentThreadId,
  paddockSubagentStatus,
  paddockThreadStop,
  parsePaddockChildThreadId,
} from "@t3tools/client-runtime/paddock-child-threads";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { paddockPendingBackgroundWork } from "@t3tools/client-runtime/paddock-background";
import { paddockThreadShell, stopPaddockSession } from "@t3tools/client-runtime/paddock-sessions";
import { paddockTokenUsage } from "@t3tools/client-runtime/paddock-timeline";
import {
  paddockTurnChanges,
  paddockTurnChangesKey,
  type PaddockTurnChanges,
} from "@t3tools/client-runtime/paddock-turn-changes";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  isOrchestrationV2WorkActive,
  RunId,
  type EnvironmentId,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderTurnTokenUsage,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts";
import { createContext, type ReactNode, use, useEffect, useLayoutEffect, useState } from "react";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  paddockChildShellAtom,
  publishPaddockChildFileChanges,
  publishPaddockChildShells,
} from "./paddockChildThreadAtoms";
import { agentAccessAtom } from "./agents";
import { pullRequestStatusesAtom } from "./github";
import { PaddockNoQuestions, PaddockQuestionsProvider } from "./paddockQuestions";
import { recordSessionLiveModel } from "./paddockSessions";
import { paddockThreadFacts } from "./threads";

import type { SessionPhase } from "../types";
import { usePaddockVisibleTurnItems } from "./paddockTimeline";

export interface PaddockThread {
  readonly session: Session;
  readonly shell: EnvironmentThreadShell;
  readonly tokenUsage: OrchestrationV2ProviderTurnTokenUsage | null;
  readonly connection: Connection;
  readonly reconnect: () => void;
  readonly live: LiveFacts | null;
  readonly canStop: boolean;
  readonly backgroundTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  /** Rejects when the stop was not taken. */
  readonly stop: (target?: { threadId: string } | { taskId: string }) => Promise<void>;
  readonly compact: () => Promise<void>;
  /** Set where the view shows one of the session's child threads instead of its main thread. */
  readonly child: PaddockChildThread | null;
}

/**
 * A child thread on view: the thread the session reports, its parent's title (null for a parent
 * child thread no open view has published yet) and its state.
 */
export interface PaddockChildThread {
  readonly thread: Thread;
  readonly parentTitle: string | null;
  readonly status: PaddockSubagentStatus;
}

export type PaddockThreadTimeline = ReturnType<typeof usePaddockVisibleTurnItems>;

export interface PaddockThreadOpening {
  readonly failed: boolean;
  readonly retry: () => void;
}

const PaddockThreadContext = createContext<PaddockThread | null>(null);
const PaddockThreadOpeningContext = createContext<PaddockThreadOpening | null>(null);
const PaddockTimelineContext = createContext<PaddockThreadTimeline | null>(null);
const PaddockTurnChangesContext = createContext<PaddockTurnChanges | null>(null);
const NO_TURN_CHANGES = paddockTurnChanges([], null);

export function usePaddockThread(): PaddockThread | null {
  return use(PaddockThreadContext);
}

export function usePaddockThreadOpening(): PaddockThreadOpening | null {
  return use(PaddockThreadOpeningContext);
}

/** The open session's timeline, collected once for the thread view and its panels. */
export function usePaddockThreadTimeline(): PaddockThreadTimeline | null {
  return use(PaddockTimelineContext);
}

/** The files each turn of the open session changed, from its file tool calls. */
export function usePaddockTurnChanges(): PaddockTurnChanges {
  return use(PaddockTurnChangesContext) ?? NO_TURN_CHANGES;
}

function useTurnChanges(timeline: PaddockThreadTimeline, runningRunId: RunId | null) {
  const next = paddockTurnChanges(timeline.visibleTurnItems, runningRunId);
  const key = paddockTurnChangesKey(next);
  const [stable, setStable] = useState({ key, value: next });
  if (stable.key === key) return stable.value;
  setStable({ key, value: next });
  return next;
}

function PaddockTimelineScope({
  environmentId,
  threadId,
  thread,
  shell,
  runningRunId,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId?: string;
  readonly thread: Omit<PaddockThread, "backgroundTasks"> | null;
  readonly shell: OrchestrationV2ThreadShell | null;
  readonly runningRunId: RunId | null;
  readonly children: ReactNode;
}) {
  const timeline = usePaddockVisibleTurnItems(threadId);
  const turnChanges = useTurnChanges(timeline, runningRunId);
  const { session } = useSession();
  const { threads } = timeline;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the shells of the child threads this timeline spawned, for their tabs and their own children's parent links
  useLayoutEffect(() => {
    if (session !== null) publishPaddockChildShells(environmentId, session, threads.values());
  }, [environmentId, session, threads]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes a child thread's file changes for the diff panel of the thread it opens beside
  useLayoutEffect(() => {
    if (threadId !== undefined) {
      publishPaddockChildFileChanges(`${environmentId}:${threadId}`, turnChanges.items);
    }
  }, [environmentId, threadId, turnChanges]);
  const [facts] = useState(() => paddockThreadFacts.owner(appAtomRegistry));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the open session's timeline to the thread projection T3 views read for it
  useLayoutEffect(() => {
    if (shell === null) facts.release();
    else facts.publish(environmentId, shell, timeline);
  }, [facts, environmentId, shell, timeline]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the thread has no projection once no view has it open
  useLayoutEffect(() => facts.release, [facts]);
  const value =
    thread === null
      ? null
      : {
          ...thread,
          backgroundTasks: paddockPendingBackgroundWork(
            threadId === undefined
              ? thread.session.id
              : paddockChildThreadId({ sessionId: thread.session.id, threadId }),
            threads.values(),
            timeline.tasks,
          ),
        };
  return (
    <PaddockThreadContext value={value}>
      <PaddockTimelineContext value={timeline}>
        <PaddockTurnChangesContext value={turnChanges}>
          {timeline.sources}
          {children}
        </PaddockTurnChangesContext>
      </PaddockTimelineContext>
    </PaddockThreadContext>
  );
}

export function PaddockChildThreadScope({
  threadId,
  children,
}: {
  readonly threadId: string;
  readonly children: ReactNode;
}) {
  const timeline = usePaddockVisibleTurnItems(threadId);
  return (
    <PaddockTimelineContext value={timeline}>
      {timeline.sources}
      {children}
    </PaddockTimelineContext>
  );
}

function PaddockThreadGate({
  environmentId,
  sessionId,
  missing,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly sessionId: string;
  readonly missing: ReactNode;
  readonly children: ReactNode;
}) {
  const client = usePaddock();
  const { session, connection, error, reconnect, compact } = useSession();
  const { canStop } = useThread("main");
  const live = useLive(sessionId);
  const liveModel = live?.facts.model ?? null;
  const pullRequestStatus = useAtomValue(
    pullRequestStatusesAtom,
    (statuses) => statuses.get(sessionId) ?? null,
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the model the harness reports for the open session, so its sidebar row and hover card name the same model as the thread
  useEffect(() => {
    if (liveModel !== null) recordSessionLiveModel(sessionId, liveModel);
  }, [sessionId, liveModel]);
  const { entries } = useTimeline();
  const turnIds = entries.flatMap((entry) => (entry.kind === "turn" ? [entry.id] : []));
  const latest = useTurn(turnIds.at(-1) ?? "").turn;
  const previous = useTurn(turnIds.at(-2) ?? "").turn;
  const shell =
    session === null
      ? null
      : paddockThreadShell(session, undefined, live?.facts ?? null, m, pullRequestStatus);
  const thread: Omit<PaddockThread, "backgroundTasks"> | null =
    session === null || shell === null
      ? null
      : {
          session,
          shell: presentThreadShell(environmentId, shell),
          tokenUsage: paddockTokenUsage(
            [previous, latest].filter((turn) => turn !== undefined),
            live?.facts.context ?? null,
          ),
          connection,
          reconnect,
          live: live?.facts ?? null,
          canStop,
          stop: (target) => stopPaddockSession(client, session.id, target),
          compact,
          child: null,
        };
  if (
    connection === "deleted" ||
    (thread === null && error instanceof PaddockError && error.status === 404)
  )
    return missing;
  const opening = thread === null ? { failed: connection === "error", retry: reconnect } : null;
  return (
    <PaddockThreadOpeningContext value={opening}>
      <PaddockTimelineScope
        environmentId={environmentId}
        thread={thread}
        shell={shell}
        runningRunId={latest?.state === "running" ? RunId.make(latest.id) : null}
      >
        {children}
      </PaddockTimelineScope>
    </PaddockThreadOpeningContext>
  );
}

const NO_COMPACT = async () => {};

/**
 * One of the session's child threads as a thread of its own: its timeline, state and Stop, on the
 * session's agent and folder. It takes no messages, so it has no questions or composer.
 */
function PaddockChildThreadGate({
  environmentId,
  child,
  missing,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly child: PaddockChildThreadRef;
  readonly missing: ReactNode;
  readonly children: ReactNode;
}) {
  const client = usePaddock();
  const { session, connection, error, reconnect } = useSession();
  const { thread, entries, error: threadError } = useThread(child.threadId);
  const canOperate = useAtomValue(agentAccessAtom(environmentId)).canOperateThreads;
  const latestTurn = useTurn(entries.findLast((entry) => entry.kind === "turn")?.id ?? "").turn;
  const parentRef =
    session === null || thread === undefined
      ? null
      : scopeThreadRef(environmentId, paddockParentThreadId(session.id, thread));
  const parentIsChild =
    parentRef !== null && parsePaddockChildThreadId(parentRef.threadId) !== null;
  const childParentShell = useAtomValue(
    paddockChildShellAtom(parentIsChild ? scopedThreadKey(parentRef) : ""),
  );
  const live = useLive(child.sessionId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes this child thread's shell, for its tab even where no open timeline spawned it
  useLayoutEffect(() => {
    if (session !== null && thread !== undefined) {
      publishPaddockChildShells(environmentId, session, [thread]);
    }
  }, [environmentId, session, thread]);
  const value: Omit<PaddockThread, "backgroundTasks"> | null =
    session === null || thread === undefined
      ? null
      : {
          session,
          shell: presentThreadShell(environmentId, paddockChildThreadShell(session, thread, m)),
          tokenUsage: null,
          connection,
          reconnect,
          live: live?.facts ?? null,
          canStop: canOperate && paddockThreadStop(child.sessionId, thread) !== null,
          stop: (target) =>
            stopPaddockSession(client, child.sessionId, target ?? { threadId: child.threadId }),
          compact: NO_COMPACT,
          child: {
            thread,
            parentTitle: parentIsChild
              ? (childParentShell?.title ?? null)
              : paddockThreadShell(session, undefined, null, m).title,
            status: paddockSubagentStatus(thread, latestTurn),
          },
        };
  if (
    connection === "deleted" ||
    (session === null && error instanceof PaddockError && error.status === 404) ||
    (thread === undefined && threadError instanceof PaddockError && threadError.status === 404)
  )
    return missing;
  const opening =
    value === null
      ? { failed: connection === "error" || threadError !== null, retry: reconnect }
      : null;
  return (
    <PaddockThreadOpeningContext value={opening}>
      <PaddockTimelineScope
        environmentId={environmentId}
        threadId={child.threadId}
        thread={value}
        shell={null}
        runningRunId={thread?.openTurnId ? RunId.make(thread.openTurnId) : null}
      >
        <PaddockNoQuestions>{children}</PaddockNoQuestions>
      </PaddockTimelineScope>
    </PaddockThreadOpeningContext>
  );
}

/**
 * The Paddock thread a route or tab names: a session's main thread by the session id, or one of
 * its child threads by the id `paddockChildThreadId` gives it.
 */
export function PaddockThreadScope({
  environmentId,
  threadId,
  missing,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: string;
  readonly missing: ReactNode;
  readonly children: ReactNode;
}) {
  const child = parsePaddockChildThreadId(threadId);
  return (
    <SessionScope sessionId={child?.sessionId ?? threadId}>
      {child === null ? (
        <PaddockThreadGate environmentId={environmentId} sessionId={threadId} missing={missing}>
          <PaddockQuestionsProvider>{children}</PaddockQuestionsProvider>
        </PaddockThreadGate>
      ) : (
        <PaddockChildThreadGate environmentId={environmentId} child={child} missing={missing}>
          {children}
        </PaddockChildThreadGate>
      )}
    </SessionScope>
  );
}

export function paddockSessionPhase(
  routeKind: "draft" | "server",
  thread: PaddockThread | null,
): SessionPhase {
  if (routeKind === "draft") return "ready";
  if (thread === null) return "connecting";
  const running =
    thread.child === null
      ? thread.session.summary.running
      : isOrchestrationV2WorkActive(thread.child.status.status);
  return running ? "running" : "ready";
}
