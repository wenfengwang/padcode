import type { Event } from "@paddockai/server";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { SCHEDULED_TASK_METADATA_KEY } from "../contract/scheduledTasks.ts";
import { call } from "../paddock.ts";
import * as ReadState from "../readState.ts";
import { sessionAccess } from "../servers.ts";
import { handler } from "./handlers.ts";

export const LATEST_USER_MESSAGE_AT = "latestUserMessageAt";

const TAIL = 50;
const QUEUED_WRITE_TIMEOUT = Duration.seconds(10);

const userMessage = (event: Event) =>
  event.type === "message.queued" &&
  (event.threadId === null || event.threadId === "main") &&
  event.data.message.kind === "user.text";

/** Only messages that reached the session contribute to its shared activity. */
export const make = Effect.sync(() => {
  const covered = new Map<string, number>();
  return handler({
    name: "user-messages",
    types: ["message.queued"],
    history: true,
    shared: true,
    handle: Effect.fn("UserMessages.handle")(function* (event, { agentId, paddock }) {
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
      const latest = tail.data.reduce(
        (best, message) =>
          message.agentId === agentId &&
          message.sessionId === sessionId &&
          userMessage(message) &&
          (message.seq ?? 0) > (best.seq ?? 0)
            ? message
            : best,
        event as Event,
      );
      const current = yield* call((signal) => session.get({ signal })).pipe(
        Effect.catchIf(
          (error) => error.status === 404,
          () => Effect.undefined,
        ),
      );
      if (!current || current.deleted || current.agentId !== agentId) return;
      const at = current.metadata[LATEST_USER_MESSAGE_AT];
      if (typeof at !== "string" || !(Date.parse(at) >= Date.parse(latest.recordedAt))) {
        yield* call((signal) =>
          session.update({ metadata: { [LATEST_USER_MESSAGE_AT]: latest.recordedAt } }, { signal }),
        );
      }
      covered.set(sessionId, latest.seq ?? seq);
    }),
    deleted: (sessionId) => Effect.sync(() => covered.delete(sessionId)),
  });
});

export const personal = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return handler({
    name: "authored-messages",
    types: ["message.queued"],
    history: true,
    handle: Effect.fn("UserMessages.personal")(function* (event, { userId, agentId }) {
      if (
        event.sessionId === null ||
        !userMessage(event) ||
        event.actor.kind !== "user" ||
        event.actor.id !== userId ||
        event.data.message.metadata?.[SCHEDULED_TASK_METADATA_KEY] != null
      )
        return;
      yield* ReadState.record(userId, agentId, event.sessionId, {
        latestUserAuthoredMessageAt: event.recordedAt,
      }).pipe(Effect.provideService(SqlClient.SqlClient, sql));
    }),
    deleted: (sessionId, { userId, agentId }) =>
      sql`DELETE FROM read_state WHERE user_id = ${userId} AND agent_id = ${agentId} AND session_id = ${sessionId}`,
  });
});

export const queuedByUser = Effect.fn("UserMessages.queuedByUser")(
  function* (userId: string, sessionId: string) {
    const latestUserAuthoredMessageAt = DateTime.formatIso(yield* DateTime.now);
    const { agent } = yield* sessionAccess(userId, sessionId);
    yield* ReadState.record(userId, agent.id, sessionId, { latestUserAuthoredMessageAt });
  },
  Effect.timeout(QUEUED_WRITE_TIMEOUT),
  (effect, userId, sessionId) =>
    effect.pipe(
      Effect.catch(() =>
        Effect.logWarning("queued message time not recorded", { userId, sessionId }),
      ),
    ),
);
