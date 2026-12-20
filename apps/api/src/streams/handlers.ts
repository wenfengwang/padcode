import type { Event, EventType, KnownEvent, Paddock } from "@paddockai/server";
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
  readonly shared?: boolean;
  readonly handle?: (event: Event, context: StreamContext) => Effect.Effect<void, Error>;
  readonly deleted?: (sessionId: string, context: StreamContext) => Effect.Effect<void, Error>;
  readonly agents?: (
    context: UserContext,
    agentIds: ReadonlySet<string>,
  ) => Effect.Effect<void, Error>;
}

/**
 * Per user, for each session its agent's session watch reports changed: `handle` gets its events of `types`
 * after Padcode's cursor, at least once, in order (be idempotent); `deleted` gets deleted sessions.
 * Only the owner stream runs shared handlers. Events before binding or joining reach only
 * history handlers. Transient failures (5xx/429/SQL) redeliver.
 */
export const handler = <const T extends EventType>(input: {
  readonly name: string;
  readonly types: ReadonlyArray<T>;
  readonly history?: boolean;
  readonly shared?: boolean;
  readonly handle?: (
    event: Extract<KnownEvent, { type: T }>,
    context: StreamContext,
  ) => Effect.Effect<void, Error>;
  readonly deleted?: (sessionId: string, context: StreamContext) => Effect.Effect<void, Error>;
  readonly agents?: (
    context: UserContext,
    agentIds: ReadonlySet<string>,
  ) => Effect.Effect<void, Error>;
}): StreamHandler => input as unknown as StreamHandler;

export class StreamHandlers extends Context.Service<StreamHandlers, ReadonlyArray<StreamHandler>>()(
  "@t3tools/padcode-api/streams/handlers/StreamHandlers",
) {}
