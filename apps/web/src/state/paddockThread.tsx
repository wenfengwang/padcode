import { useAtomValue } from "@effect/atom-react";
import { type LiveFacts, PaddockError, type Session, type Thread } from "@paddockai/client";
import type { Connection } from "@paddockai/react";
import {
  SessionScope,
  useLive,
  usePaddock,
  useSession,
  useThread,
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
import { usePublishPaddockThreadFacts } from "@t3tools/client-runtime/paddock-timeline-sources";
import type { PaddockThreadShellInputs } from "@t3tools/client-runtime/agents/thread-facts";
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
} from "@t3tools/contracts";
import { createContext, type ReactNode, use, useEffect, useLayoutEffect, useState } from "react";
import { m } from "../i18n/messages";
import { OpeningThreadState } from "../components/OpeningThreadState";
import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  paddockChildShellAtom,
  publishPaddockChildFileChanges,
  publishPaddockChildShells,
} from "./paddockChildThreadAtoms";
import { agentAccessAtom } from "./agents";
import { pullRequestStatusesAtom } from "./github";
import { PaddockNoQuestions, PaddockQuestionsProvider } from "./paddockQuestions";
import { agentSessionTargetAtom, recordSessionLiveModel } from "./paddockSessions";
import { useSessionReadState } from "./readState";
import { paddockThreadFacts } from "./threads";

import type { SessionPhase } from "../types";
import { usePaddockVisibleTurnItems } from "./paddockTimeline";

const NO_PULL_REQUEST_STATUSES: ReadonlyArray<never> = [];

export interface PaddockThread {
  readonly session: Session;
  readonly shell: EnvironmentThreadShell;
  readonly tokenUsage: OrchestrationV2ProviderTurnTokenUsage | null;
  readonly connection: Connection;
  readonly retryInMs: number | null;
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

function useTurnChanges(timeline: PaddockThreadTimeline) {
  const next = paddockTurnChanges(
    timeline.visibleTurnItems,
    timeline.openTurnId === null ? null : RunId.make(timeline.openTurnId),
  );
  const key = paddockTurnChangesKey(next);
  const [stable, setStable] = useState({ key, value: next });
  if (stable.key === key) return stable.value;
  setStable({ key, value: next });
  return next;
}

const newFactsOwner = () => paddockThreadFacts.owner(appAtomRegistry);

function PaddockTimelineScope({
  environmentId,
  sessionId,
  threadId,
  thread,
  shellInputs,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly sessionId: string;
  readonly threadId?: string;
  readonly thread: Omit<PaddockThread, "backgroundTasks" | "tokenUsage"> | null;
  readonly shellInputs: PaddockThreadShellInputs | null;
  readonly children: ReactNode;
}) {
  const timeline = usePaddockVisibleTurnItems(threadId, sessionId);
  const turnChanges = useTurnChanges(timeline);
  const { session } = useSession();
  const { threads } = timeline;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the shells of the child threads this timeline spawned, for their tabs and their own children's parent links
  useLayoutEffect(() => {
    if (session !== null) publishPaddockChildShells(environmentId, session, threads.values());
  }, [environmentId, session, threads]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes a child thread's file changes for the diff panel of the thread it opens beside
  useLayoutEffect(() => {
    if (threadId !== undefined) {
      publishPaddockChildFileChanges(environmentId, threadId, turnChanges.items);
    }
  }, [environmentId, threadId, turnChanges]);
  usePublishPaddockThreadFacts(timeline.sink, shellInputs, newFactsOwner);
  const turns = timeline.nodes.flatMap((node) => (node.kind === "turn" ? [node.turn] : []));
  const value =
    thread === null
      ? null
      : {
          ...thread,
          tokenUsage:
            threadId === undefined
              ? paddockTokenUsage(turns.slice(-2), thread.live?.context ?? null)
              : null,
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
  const { session: watched, connection, retryInMs, error, reconnect, compact } = useSession();
  const session = watched?.id === sessionId && watched.agentId === environmentId ? watched : null;
  const { canStop } = useThread("main");
  const live = useLive(sessionId);
  const liveModel = live?.facts.model ?? null;
  const pullRequestStatuses = useAtomValue(
    pullRequestStatusesAtom,
    (statuses) => statuses.get(sessionId) ?? NO_PULL_REQUEST_STATUSES,
  );
  const readState = useSessionReadState(sessionId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the model the harness reports for the open session, so its sidebar row and hover card name the same model as the thread
  useEffect(() => {
    if (session !== null && liveModel !== null)
      recordSessionLiveModel(environmentId, sessionId, liveModel);
  }, [environmentId, session, sessionId, liveModel]);
  const shell =
    session === null
      ? null
      : paddockThreadShell(
          session,
          undefined,
          live?.facts ?? null,
          m,
          pullRequestStatuses,
          readState,
        );
  const thread: Omit<PaddockThread, "backgroundTasks" | "tokenUsage"> | null =
    session === null || shell === null
      ? null
      : {
          session,
          shell: presentThreadShell(environmentId, shell),
          connection,
          retryInMs,
          reconnect,
          live: live?.facts ?? null,
          canStop,
          stop: (target) => stopPaddockSession(client, session.id, target),
          compact,
          child: null,
        };
  if (
    (watched !== null && session === null) ||
    connection === "deleted" ||
    (thread === null && error instanceof PaddockError && error.status === 404)
  )
    return missing;
  const opening = thread === null ? { failed: connection === "error", retry: reconnect } : null;
  return (
    <PaddockThreadOpeningContext value={opening}>
      <PaddockTimelineScope
        environmentId={environmentId}
        sessionId={sessionId}
        thread={thread}
        shellInputs={{ liveModel, liveEffort: live?.facts.effort ?? null, pullRequestStatuses }}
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
  const { session: watched, connection, retryInMs, error, reconnect } = useSession();
  const session =
    watched?.id === child.sessionId && watched.agentId === environmentId ? watched : null;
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
  const value: Omit<PaddockThread, "backgroundTasks" | "tokenUsage"> | null =
    session === null || thread === undefined
      ? null
      : {
          session,
          shell: presentThreadShell(environmentId, paddockChildThreadShell(session, thread, m)),
          connection,
          retryInMs,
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
    (watched !== null && session === null) ||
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
        sessionId={child.sessionId}
        threadId={child.threadId}
        thread={value}
        shellInputs={thread === undefined ? null : { thread }}
      >
        <PaddockNoQuestions>{children}</PaddockNoQuestions>
      </PaddockTimelineScope>
    </PaddockThreadOpeningContext>
  );
}

export function AgentThreadScope(props: Parameters<typeof PaddockThreadScope>[0]) {
  const atom = agentSessionTargetAtom(props.environmentId, props.threadId);
  const target = useAtomValue(atom);
  if (target === "pending" || target === "failed")
    return (
      <OpeningThreadState
        opening={{ failed: target === "failed", retry: () => appAtomRegistry.refresh(atom) }}
      />
    );
  if (target !== "available") return props.missing;
  return <PaddockThreadScope {...props} />;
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
