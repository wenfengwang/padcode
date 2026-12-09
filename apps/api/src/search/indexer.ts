import { type Event, isEvent, isMessage } from "@paddockai/server";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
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
const PAGE_TIMEOUT = Duration.seconds(30);
const TITLE_DOC = "title";

type Kind = "title" | "user" | "assistant";

class EventWithoutSeq extends Schema.TaggedError<EventWithoutSeq>()("EventWithoutSeq", {
  agentId: Schema.String,
}) {}

interface Indexed {
  readonly userId: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly seq: number;
  readonly at: string;
}

const onMainThread = (event: Event) => event.threadId === null || event.threadId === "main";

const titleOf = (value: unknown) => (typeof value === "string" ? value.trim() : "");

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;

  const put = (doc: Indexed, docId: string, kind: Kind, body: string) =>
    sql`
      INSERT INTO search_docs (user_id, agent_id, session_id, doc_id, kind, body, at, seq)
      VALUES (${doc.userId}, ${doc.agentId}, ${doc.sessionId}, ${docId}, ${kind}, ${body},
        ${doc.at}::timestamptz, ${doc.seq})
      ON CONFLICT (user_id, session_id, doc_id) DO UPDATE SET
        agent_id = EXCLUDED.agent_id, kind = EXCLUDED.kind, body = EXCLUDED.body,
        at = EXCLUDED.at, seq = EXCLUDED.seq
      WHERE search_docs.seq < EXCLUDED.seq
    `;

  const index = Effect.fn("Search.index")(function* (event: Event, userId: string) {
    const sessionId = event.sessionId;
    const seq = event.seq;
    if (sessionId === null || seq === undefined) return;
    const doc: Indexed = { userId, agentId: event.agentId, sessionId, seq, at: event.occurredAt };
    if (isEvent(event, "session.lifecycle.deleted")) {
      yield* sql`
        INSERT INTO search_deleted_sessions (user_id, agent_id, session_id)
        VALUES (${userId}, ${event.agentId}, ${sessionId})
        ON CONFLICT DO NOTHING
      `;
      yield* sql`DELETE FROM search_docs WHERE user_id = ${userId} AND session_id = ${sessionId}`;
      return;
    }
    if (isEvent(event, "session.lifecycle.created")) {
      const title = titleOf(event.data.metadata.title);
      if (title !== "") yield* put(doc, TITLE_DOC, "title", title);
      return;
    }
    if (isEvent(event, "session.metadata.updated")) {
      const change = event.data.changes.title;
      if (change !== undefined) yield* put(doc, TITLE_DOC, "title", titleOf(change.to));
      return;
    }
    if (isEvent(event, "message.cancelled")) {
      yield* put(doc, event.data.messageId, "user", "");
      return;
    }
    if (!onMainThread(event)) return;
    if (isEvent(event, "message.queued")) {
      const message = event.data.message;
      if (isMessage(message, "user.text") && message.content.text.trim() !== "") {
        yield* put(doc, message.id, "user", message.content.text);
      }
      return;
    }
    if (isEvent(event, "message.created")) {
      const message = event.data.message;
      if (isMessage(message, "assistant.text") && message.content.text.trim() !== "") {
        yield* put(doc, message.id, "assistant", message.content.text);
      }
    }
  });

  return handler({
    name: "search",
    types: TYPES,
    handle: (event, { userId }) => index(event, userId),
    backfill: Effect.fn("Search.backfill")(function* ({ userId, agentId, paddock }, until) {
      if (until === 0) return;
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
        ).pipe(Effect.timeout(PAGE_TIMEOUT));
        let done = page.nextCursor === null || page.data.length === 0;
        for (const event of page.data) {
          if (event.seq === undefined) {
            return yield* new EventWithoutSeq({ agentId });
          }
          if (event.seq > until) {
            done = true;
            break;
          }
          yield* index(event, userId);
          after = event.seq;
        }
        done ||= after >= until;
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
      yield* sql`DELETE FROM search_deleted_sessions WHERE user_id = ${userId} AND ${gone}`;
      yield* sql`DELETE FROM search_backfills WHERE user_id = ${userId} AND ${gone}`;
    }),
  });
});
