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
  readonly handle: (event: Event, context: StreamContext) => Effect.Effect<void, Error>;
  readonly backfill?: (context: StreamContext, until: number) => Effect.Effect<void, Error>;
  readonly agents?: (
    context: UserContext,
    agentIds: ReadonlySet<string>,
  ) => Effect.Effect<void, Error>;
}

/**
 * `handle` gets each stored event of `types` at least once, in log order per agent, maybe late; it
 * must be idempotent. SqlError, timeout or ApiError 5xx/429 redeliver; other failures skip it.
 * `backfill` gets the seq the agent's stream starts after, once per agent per consumer start, to read
 * what came before; `agents` gets the user's agents when they change. Both retry the same failures.
 */
export const handler = <const T extends EventType>(input: {
  readonly name: string;
  readonly types: ReadonlyArray<T>;
  readonly handle: (
    event: Extract<KnownEvent, { type: T }>,
    context: StreamContext,
  ) => Effect.Effect<void, Error>;
  readonly backfill?: (context: StreamContext, until: number) => Effect.Effect<void, Error>;
  readonly agents?: (
    context: UserContext,
    agentIds: ReadonlySet<string>,
  ) => Effect.Effect<void, Error>;
}): StreamHandler => input as unknown as StreamHandler;

export class StreamHandlers extends Context.Service<StreamHandlers, ReadonlyArray<StreamHandler>>()(
  "@t3tools/padcode-api/streams/handlers/StreamHandlers",
) {}
