import { type LiveFacts, PaddockError, type Session } from "@paddockai/client";
import type { Connection } from "@paddockai/react";
import {
  SessionScope,
  useLive,
  useSession,
  useTasks,
  useThread,
  useTimeline,
  useTurn,
} from "@paddockai/react";
import { paddockThreadShell } from "@t3tools/client-runtime/paddock-sessions";
import {
  paddockPendingBackgroundTasks,
  paddockTokenUsage,
} from "@t3tools/client-runtime/paddock-timeline";
import {
  paddockTurnChanges,
  type PaddockTurnChanges,
} from "@t3tools/client-runtime/paddock-turn-changes";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import {
  RunId,
  type EnvironmentId,
  type OrchestrationV2PendingBackgroundTask,
  type OrchestrationV2ProviderTurnTokenUsage,
} from "@t3tools/contracts";
import { createContext, type ReactNode, use, useEffect, useState } from "react";
import { m } from "../i18n/messages";
import { PaddockQuestionsProvider } from "./paddockQuestions";
import { recordSessionLiveModel } from "./paddockSessions";

import type { SessionPhase } from "../types";
import { usePaddockVisibleTurnItems } from "./paddockTimeline";

export interface PaddockThread {
  readonly session: Session;
  readonly shell: EnvironmentThreadShell;
  readonly tokenUsage: OrchestrationV2ProviderTurnTokenUsage | null;
  readonly connection: Connection;
  readonly live: LiveFacts | null;
  readonly canStop: boolean;
  readonly backgroundTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>;
  readonly stop: (target?: { threadId: string } | { taskId: string }) => Promise<void>;
  readonly compact: () => Promise<void>;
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
  const key = JSON.stringify([
    next.summaries,
    [...next.items].map(([itemKey, change]) => [itemKey, change.updatedAt, change.status]),
  ]);
  const [stable, setStable] = useState({ key, value: next });
  if (stable.key === key) return stable.value;
  setStable({ key, value: next });
  return next;
}

function PaddockTimelineScope({
  runningRunId,
  children,
}: {
  readonly runningRunId: RunId | null;
  readonly children: ReactNode;
}) {
  const timeline = usePaddockVisibleTurnItems();
  const turnChanges = useTurnChanges(timeline, runningRunId);
  return (
    <PaddockTimelineContext value={timeline}>
      <PaddockTurnChangesContext value={turnChanges}>
        {timeline.sources}
        {children}
      </PaddockTurnChangesContext>
    </PaddockTimelineContext>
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
  const { session, connection, error, reconnect, stop, compact } = useSession();
  const { canStop } = useThread("main");
  const live = useLive(sessionId);
  const liveModel = live?.facts.model ?? null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the model the harness reports for the open session, so its sidebar row and hover card name the same model as the thread
  useEffect(() => {
    if (liveModel !== null) recordSessionLiveModel(sessionId, liveModel);
  }, [sessionId, liveModel]);
  const { entries } = useTimeline();
  const tasks = useTasks();
  const turnIds = entries.flatMap((entry) => (entry.kind === "turn" ? [entry.id] : []));
  const latest = useTurn(turnIds.at(-1) ?? "").turn;
  const previous = useTurn(turnIds.at(-2) ?? "").turn;
  const thread =
    session === null
      ? null
      : {
          session,
          shell: presentThreadShell(
            environmentId,
            paddockThreadShell(session, undefined, live?.facts ?? null, m),
          ),
          tokenUsage: paddockTokenUsage(
            [previous, latest].filter((turn) => turn !== undefined),
            live?.facts.context ?? null,
          ),
          connection,
          live: live?.facts ?? null,
          canStop,
          backgroundTasks: paddockPendingBackgroundTasks(tasks),
          stop,
          compact,
        };
  if (
    connection === "deleted" ||
    (thread === null && error instanceof PaddockError && error.status === 404)
  )
    return missing;
  const opening = thread === null ? { failed: connection === "error", retry: reconnect } : null;
  return (
    <PaddockThreadContext value={thread}>
      <PaddockThreadOpeningContext value={opening}>
        <PaddockTimelineScope
          runningRunId={latest?.state === "running" ? RunId.make(latest.id) : null}
        >
          {children}
        </PaddockTimelineScope>
      </PaddockThreadOpeningContext>
    </PaddockThreadContext>
  );
}

export function PaddockThreadScope({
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
  return (
    <SessionScope sessionId={sessionId}>
      <PaddockThreadGate environmentId={environmentId} sessionId={sessionId} missing={missing}>
        <PaddockQuestionsProvider>{children}</PaddockQuestionsProvider>
      </PaddockThreadGate>
    </SessionScope>
  );
}

export function paddockSessionPhase(
  routeKind: "draft" | "server",
  thread: PaddockThread | null,
): SessionPhase {
  if (routeKind === "draft") return "ready";
  if (thread === null) return "connecting";
  return thread.session.summary.running ? "running" : "ready";
}
