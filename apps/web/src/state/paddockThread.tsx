import { PaddockError, type Session } from "@paddockai/client";
import type { Connection } from "@paddockai/react";
import { SessionScope, useSession, useTimeline, useTurn } from "@paddockai/react";
import { paddockThreadShell } from "@t3tools/client-runtime/paddock-sessions";
import { paddockTokenUsage } from "@t3tools/client-runtime/paddock-timeline";
import {
  paddockTurnChanges,
  type PaddockTurnChanges,
} from "@t3tools/client-runtime/paddock-turn-changes";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, OrchestrationV2ProviderTurnTokenUsage } from "@t3tools/contracts";
import { createContext, type ReactNode, use, useState } from "react";

import { usePaddockVisibleTurnItems } from "./paddockTimeline";

export interface PaddockThread {
  readonly session: Session;
  readonly shell: EnvironmentThreadShell;
  readonly tokenUsage: OrchestrationV2ProviderTurnTokenUsage | null;
  readonly connection: Connection;
}

export type PaddockThreadTimeline = ReturnType<typeof usePaddockVisibleTurnItems>;

const PaddockThreadContext = createContext<PaddockThread | null>(null);
const PaddockTimelineContext = createContext<PaddockThreadTimeline | null>(null);
const PaddockTurnChangesContext = createContext<PaddockTurnChanges | null>(null);
const NO_TURN_CHANGES = paddockTurnChanges([]);

/** The open Paddock session; null in a view without one (a local draft). */
export function usePaddockThread(): PaddockThread | null {
  return use(PaddockThreadContext);
}

/** The open session's timeline, collected once for the thread view and its panels. */
export function usePaddockThreadTimeline(): PaddockThreadTimeline | null {
  return use(PaddockTimelineContext);
}

/** The files each turn of the open session changed, from its file tool calls. */
export function usePaddockTurnChanges(): PaddockTurnChanges {
  return use(PaddockTurnChangesContext) ?? NO_TURN_CHANGES;
}

function useTurnChanges(timeline: PaddockThreadTimeline): PaddockTurnChanges {
  const next = paddockTurnChanges(timeline.visibleTurnItems);
  const key = JSON.stringify([
    next.summaries,
    [...next.fileChanges.values()].flat().map((change) => [change.id, change.updatedAt]),
  ]);
  const [stable, setStable] = useState({ key, value: next });
  if (stable.key === key) return stable.value;
  setStable({ key, value: next });
  return next;
}

function PaddockThreadGate({
  environmentId,
  missing,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly missing: ReactNode;
  readonly children: ReactNode;
}) {
  const { session, connection, error } = useSession();
  const timeline = usePaddockVisibleTurnItems();
  const turnChanges = useTurnChanges(timeline);
  const { entries } = useTimeline();
  const turnIds = entries.flatMap((entry) => (entry.kind === "turn" ? [entry.id] : []));
  const latest = useTurn(turnIds.at(-1) ?? "").turn;
  const previous = useTurn(turnIds.at(-2) ?? "").turn;
  const thread =
    session === null
      ? null
      : {
          session,
          shell: presentThreadShell(environmentId, paddockThreadShell(session)),
          tokenUsage: paddockTokenUsage([previous, latest].filter((turn) => turn !== undefined)),
          connection,
        };
  if (
    connection === "deleted" ||
    (thread === null && error instanceof PaddockError && error.status === 404)
  )
    return missing;
  return (
    <PaddockThreadContext value={thread}>
      <PaddockTimelineContext value={timeline}>
        <PaddockTurnChangesContext value={turnChanges}>
          {timeline.sources}
          {children}
        </PaddockTurnChangesContext>
      </PaddockTimelineContext>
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
      <PaddockThreadGate environmentId={environmentId} missing={missing}>
        {children}
      </PaddockThreadGate>
    </SessionScope>
  );
}
