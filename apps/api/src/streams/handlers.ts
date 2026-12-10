import type { Event, EventType, KnownEvent, Paddock, Session } from "@paddockai/server";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface UserContext {
  readonly userId: string;
  readonly projectId: string;
  readonly paddock: Paddock;
}

export interface StreamContext extends UserContext {
  readonly agentId: string;
}

export interface StreamHandler {
  readonly name: string;
  readonly types: ReadonlyArray<EventType>;
  readonly history?: boolean;
  readonly handle?: (event: Event, context: StreamContext) => Effect.Effect<void, Error>;
  readonly session?: (session: Session, context: StreamContext) => Effect.Effect<void, Error>;
  readonly deleted?: (sessionId: string, context: StreamContext) => Effect.Effect<void, Error>;
  readonly agents?: (
    context: UserContext,
    agentIds: ReadonlySet<string>,
  ) => Effect.Effect<void, Error>;
}

/**
 * Per user: `session` gets each session change, `deleted` each deleted session; `handle` gets the
 * changed session's events of `types` after its cursor, at least once, in order (be idempotent).
 * Sessions from before the user bound Padcode reach only `history` handlers; 5xx/429/SQL redeliver.
 */
export const handler = <const T extends EventType>(input: {
  readonly name: string;
  readonly types: ReadonlyArray<T>;
  readonly history?: boolean;
  readonly handle?: (
    event: Extract<KnownEvent, { type: T }>,
    context: StreamContext,
  ) => Effect.Effect<void, Error>;
  readonly session?: (session: Session, context: StreamContext) => Effect.Effect<void, Error>;
  readonly deleted?: (sessionId: string, context: StreamContext) => Effect.Effect<void, Error>;
  readonly agents?: (
    context: UserContext,
    agentIds: ReadonlySet<string>,
  ) => Effect.Effect<void, Error>;
}): StreamHandler => input as unknown as StreamHandler;

export class StreamHandlers extends Context.Service<StreamHandlers, ReadonlyArray<StreamHandler>>()(
  "@t3tools/padcode-api/streams/handlers/StreamHandlers",
) {}
