import type { Event, Paddock } from "@paddockai/server";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { call } from "../paddock.ts";
import { handler } from "./handlers.ts";

export const LATEST_USER_MESSAGE_AT = "latestUserMessageAt";
export const LATEST_USER_AUTHORED_MESSAGE_AT = "latestUserAuthoredMessageAt";

const LOOKAHEAD = 200;

const userMessage = (event: Event) =>
  event.type === "message.queued" &&
  (event.threadId === null || event.threadId === "main") &&
  event.data.message.kind === "user.text";

const authoredBy = (event: Event, userId: string) =>
  event.actor.kind === "user" && event.actor.id === userId;

const newer = (at: string, current: unknown) =>
  typeof current !== "string" ||
  Number.isNaN(Date.parse(current)) ||
  Date.parse(at) > Date.parse(current);

/**
 * The times the thread list sorts by, kept in session metadata as ISO times: `latestUserMessageAt`
 * is the newest user message on the main thread from anyone, `latestUserAuthoredMessageAt` the
 * newest one the Padcode user wrote. Metadata writes leave the session's lastActivityAt alone.
 */
export const make = Effect.succeed(
  handler({
    name: "user-messages",
    types: ["message.queued"],
    history: true,
    handle: Effect.fn("UserMessages.handle")(function* (event, { userId, paddock }) {
      const { sessionId, seq } = event;
      if (sessionId === null || seq === undefined || !userMessage(event)) return;
      const session = paddock.session(sessionId);
      const later = yield* call(
        async (signal) =>
          await session.events.list(
            { after: seq, types: ["message.queued"], limit: LOOKAHEAD },
            { signal },
          ),
      );
      const laterMessages = later.data.filter(userMessage);
      const writeLatest = laterMessages.length === 0;
      const writeAuthored =
        authoredBy(event, userId) && !laterMessages.some((next) => authoredBy(next, userId));
      if (!writeLatest && !writeAuthored) return;
      const current = yield* call((signal) => session.get({ signal })).pipe(
        Effect.catchIf(
          (error) => error.status === 404,
          () => Effect.undefined,
        ),
      );
      if (current === undefined || current.deleted) return;
      const at = event.recordedAt;
      const metadata: Record<string, string> = {};
      if (writeLatest && newer(at, current.metadata[LATEST_USER_MESSAGE_AT])) {
        metadata[LATEST_USER_MESSAGE_AT] = at;
      }
      if (writeAuthored && newer(at, current.metadata[LATEST_USER_AUTHORED_MESSAGE_AT])) {
        metadata[LATEST_USER_AUTHORED_MESSAGE_AT] = at;
      }
      if (Object.keys(metadata).length === 0) return;
      yield* call((signal) => session.update({ metadata }, { signal }));
    }),
  }),
);

export const queuedByUser = Effect.fn("UserMessages.queuedByUser")(function* (
  paddock: Paddock,
  sessionId: string,
) {
  const at = DateTime.formatIso(yield* DateTime.now);
  yield* call((signal) =>
    paddock
      .session(sessionId)
      .update(
        { metadata: { [LATEST_USER_MESSAGE_AT]: at, [LATEST_USER_AUTHORED_MESSAGE_AT]: at } },
        { signal },
      ),
  ).pipe(
    Effect.catch((error) =>
      Effect.logWarning("queued message time not recorded", { sessionId, error: error.message }),
    ),
  );
});
