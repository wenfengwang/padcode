import type { Event, Paddock } from "@paddockai/server";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";

import { call } from "../paddock.ts";
import { handler } from "./handlers.ts";

export const LATEST_USER_MESSAGE_AT = "latestUserMessageAt";
export const LATEST_USER_AUTHORED_MESSAGE_AT = "latestUserAuthoredMessageAt";

const TAIL = 50;
const QUEUED_WRITE_TIMEOUT = Duration.seconds(10);

const userMessage = (event: Event) =>
  event.type === "message.queued" &&
  (event.threadId === null || event.threadId === "main") &&
  event.data.message.kind === "user.text";

const authoredBy = (event: Event, userId: string) =>
  event.actor.kind === "user" && event.actor.id === userId;

const newest = (events: ReadonlyArray<Event>) =>
  events.reduce<Event | undefined>(
    (best, event) => (best === undefined || (event.seq ?? 0) > (best.seq ?? 0) ? event : best),
    undefined,
  );

const newer = (at: string, current: unknown) =>
  typeof current !== "string" ||
  Number.isNaN(Date.parse(current)) ||
  Date.parse(at) > Date.parse(current);

/**
 * Session metadata the thread list sorts by, as ISO times: `latestUserMessageAt` is the newest
 * user message on the main thread from anyone, `latestUserAuthoredMessageAt` the newest one the
 * Padcode user wrote. Neither ever moves back.
 */
export const make = Effect.sync(() => {
  const covered = new Map<string, number>();
  return handler({
    name: "user-messages",
    types: ["message.queued"],
    history: true,
    handle: Effect.fn("UserMessages.handle")(function* (event, { userId, paddock }) {
      const { sessionId, seq } = event;
      if (sessionId === null || seq === undefined || !userMessage(event)) return;
      if ((covered.get(sessionId) ?? 0) >= seq) return;
      const session = paddock.session(sessionId);
      const tail = yield* call(
        async (signal) =>
          await session.events.list(
            { before: "head", types: ["message.queued"], limit: TAIL },
            { signal },
          ),
      );
      const messages = [event, ...tail.data.filter(userMessage)];
      const latest = newest(messages);
      const authored = newest(messages.filter((message) => authoredBy(message, userId)));
      const current = yield* call((signal) => session.get({ signal })).pipe(
        Effect.catchIf(
          (error) => error.status === 404,
          () => Effect.undefined,
        ),
      );
      if (current === undefined || current.deleted) return;
      const metadata: Record<string, string> = {};
      if (
        latest !== undefined &&
        newer(latest.recordedAt, current.metadata[LATEST_USER_MESSAGE_AT])
      ) {
        metadata[LATEST_USER_MESSAGE_AT] = latest.recordedAt;
      }
      if (
        authored !== undefined &&
        newer(authored.recordedAt, current.metadata[LATEST_USER_AUTHORED_MESSAGE_AT])
      ) {
        metadata[LATEST_USER_AUTHORED_MESSAGE_AT] = authored.recordedAt;
      }
      if (Object.keys(metadata).length > 0) {
        yield* call((signal) => session.update({ metadata }, { signal }));
      }
      covered.set(sessionId, Math.max(seq, ...tail.data.map((message) => message.seq ?? 0)));
    }),
    deleted: (sessionId) => Effect.sync(() => covered.delete(sessionId)),
  });
});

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
    Effect.timeout(QUEUED_WRITE_TIMEOUT),
    Effect.catch((error) =>
      Effect.logWarning("queued message time not recorded", { sessionId, error: String(error) }),
    ),
  );
});
