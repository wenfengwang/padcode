import { type Event, isEvent, isMessage } from "@paddockai/server";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { call } from "../paddock.ts";
import { handler } from "../streams/handlers.ts";

const TYPES = [
  "message.queued",
  "message.created",
  "message.cancelled",
  "session.lifecycle.created",
  "session.metadata.updated",
  "session.lifecycle.deleted",
] as const;

const BACKFILL_PAGE = 200;
const TITLE_DOC = "title";

const onMainThread = (event: Event) => event.threadId === null || event.threadId === "main";

const titleOf = (value: unknown) =>
  typeof value === "string" && value.trim() !== "" ? value.trim() : null;

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const put = (
    userId: string,
    event: Event & { readonly sessionId: string },
    docId: string,
    kind: "title" | "user" | "assistant",
    body: string,
  ) =>
    sql`
      INSERT INTO search_docs (user_id, agent_id, session_id, doc_id, kind, body, at)
      VALUES (${userId}, ${event.agentId}, ${event.sessionId}, ${docId}, ${kind}, ${body},
        ${event.occurredAt}::timestamptz)
      ON CONFLICT (user_id, session_id, doc_id) DO UPDATE SET
        agent_id = EXCLUDED.agent_id, kind = EXCLUDED.kind, body = EXCLUDED.body, at = EXCLUDED.at
    `;

  const drop = (userId: string, sessionId: string, docId: string) =>
    sql`
      DELETE FROM search_docs
      WHERE user_id = ${userId} AND session_id = ${sessionId} AND doc_id = ${docId}
    `;

  const index = Effect.fn("Search.index")(function* (event: Event, userId: string) {
    const sessionId = event.sessionId;
    if (sessionId === null) return;
    const scoped = { ...event, sessionId };
    if (isEvent(event, "session.lifecycle.deleted")) {
      yield* sql`DELETE FROM search_docs WHERE user_id = ${userId} AND session_id = ${sessionId}`;
      return;
    }
    if (isEvent(event, "session.lifecycle.created")) {
      const title = titleOf(event.data.metadata.title);
      if (title !== null) yield* put(userId, scoped, TITLE_DOC, "title", title);
      return;
    }
    if (isEvent(event, "session.metadata.updated")) {
      const change = event.data.changes.title;
      if (change === undefined) return;
      const title = titleOf(change.to);
      yield* title === null
        ? drop(userId, sessionId, TITLE_DOC)
        : put(userId, scoped, TITLE_DOC, "title", title);
      return;
    }
    if (isEvent(event, "message.cancelled")) {
      yield* drop(userId, sessionId, event.data.messageId);
      return;
    }
    if (!onMainThread(event)) return;
    if (isEvent(event, "message.queued")) {
      const message = event.data.message;
      if (isMessage(message, "user.text") && message.content.text.trim() !== "") {
        yield* put(userId, scoped, message.id, "user", message.content.text);
      }
      return;
    }
    if (isEvent(event, "message.created")) {
      const message = event.data.message;
      if (isMessage(message, "assistant.text") && message.content.text.trim() !== "") {
        yield* put(userId, scoped, message.id, "assistant", message.content.text);
      }
    }
  });

  return handler({
    name: "search",
    types: TYPES,
    handle: (event, { userId }) => index(event, userId),
    backfill: Effect.fn("Search.backfill")(function* ({ userId, agentId, paddock }) {
      const [progress] = yield* sql<{ readonly after: string; readonly done: boolean }>`
        SELECT after, done FROM search_backfills WHERE user_id = ${userId} AND agent_id = ${agentId}
      `;
      if (progress?.done === true) return;
      let after = Number(progress?.after ?? 0);
      const events = paddock.agent(agentId).events;
      while (true) {
        const page = yield* call(
          async (signal) =>
            await events.list({ after, types: [...TYPES], limit: BACKFILL_PAGE }, { signal }),
        );
        for (const event of page.data) {
          yield* index(event, userId);
          after = Math.max(after, event.seq ?? after);
        }
        const done = page.nextCursor === null || page.data.length === 0;
        yield* sql`
          INSERT INTO search_backfills (user_id, agent_id, after, done)
          VALUES (${userId}, ${agentId}, ${after}, ${done})
          ON CONFLICT (user_id, agent_id) DO UPDATE SET after = EXCLUDED.after, done = EXCLUDED.done
        `;
        if (done) return;
      }
    }),
    agents: Effect.fn("Search.agents")(function* ({ userId }, agentIds) {
      const gone = agentIds.size === 0 ? sql`true` : sql`agent_id NOT IN ${sql.in([...agentIds])}`;
      yield* sql`DELETE FROM search_docs WHERE user_id = ${userId} AND ${gone}`;
      yield* sql`DELETE FROM search_backfills WHERE user_id = ${userId} AND ${gone}`;
    }),
  });
});
