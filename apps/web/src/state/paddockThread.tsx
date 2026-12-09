import { PaddockError, type Session } from "@paddockai/client";
import type { Connection } from "@paddockai/react";
import { SessionScope, useSession, useTimeline, useTurn } from "@paddockai/react";
import { paddockThreadShell } from "@t3tools/client-runtime/paddock-sessions";
import { paddockTokenUsage } from "@t3tools/client-runtime/paddock-timeline";
import {
  presentThreadShell,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/models";
import type { EnvironmentId, OrchestrationV2ProviderTurnTokenUsage } from "@t3tools/contracts";
import { createContext, type ReactNode, use } from "react";

export interface PaddockThread {
  readonly session: Session;
  readonly shell: EnvironmentThreadShell;
  readonly tokenUsage: OrchestrationV2ProviderTurnTokenUsage | null;
  readonly connection: Connection;
}

const PaddockThreadContext = createContext<PaddockThread | null>(null);

/** The open Paddock session; null in a view without one (a local draft). */
export function usePaddockThread(): PaddockThread | null {
  return use(PaddockThreadContext);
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
  return <PaddockThreadContext value={thread}>{children}</PaddockThreadContext>;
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
