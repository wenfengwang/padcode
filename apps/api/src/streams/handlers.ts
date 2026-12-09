import type { Event, EventOf, EventType, Paddock } from "@paddockai/server";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

export interface StreamContext {
  readonly userId: string;
  readonly projectId: string;
  readonly agentId: string;
  readonly paddock: Paddock;
}

export interface StreamHandler {
  readonly name: string;
  readonly types: ReadonlyArray<EventType>;
  readonly handle: (event: Event, context: StreamContext) => Effect.Effect<void, Error>;
}

/**
 * Gets each stored event of `types` at least once, in log order per agent, possibly long after it
 * happened (check `occurredAt`). Must be idempotent. Failing with a SqlError, a timeout or an
 * ApiError 5xx/429 redelivers the event later; any other failure is logged and the event skipped.
 */
export const handler = <const T extends EventType>(input: {
  readonly name: string;
  readonly types: ReadonlyArray<T>;
  readonly handle: (event: EventOf<T>, context: StreamContext) => Effect.Effect<void, Error>;
}): StreamHandler => input as unknown as StreamHandler;

export class StreamHandlers extends Context.Service<StreamHandlers, ReadonlyArray<StreamHandler>>()(
  "@t3tools/padcode-api/streams/handlers/StreamHandlers",
) {}
