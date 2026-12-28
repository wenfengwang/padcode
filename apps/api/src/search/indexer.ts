import type { Event } from "@paddockai/server";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { handler } from "../streams/handlers.ts";
import { legacyMessage, searchableText, writtenText } from "../writtenText.ts";

const TYPES = [
  "message.queued",
  "message.created",
  "message.cancelled",
  "session.lifecycle.created",
  "session.metadata.updated",
] as const;

const TITLE_DOC = "title";

type Kind = "title" | "user" | "assistant";

interface Indexed {
  readonly userId: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly seq: number;
  readonly at: string;
}

const onMainThread = (event: Event) => event.threadId === null || event.threadId === "main";

const isArchived = (value: unknown) =>
  value === "true" ||
  (typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value) &&
    !Number.isNaN(Date.parse(value)));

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

  const archive = (doc: Indexed, archived: boolean) =>
    sql`
      INSERT INTO search_sessions (user_id, agent_id, session_id, archived, seq)
      SELECT ${doc.userId}, ${doc.agentId}, ${doc.sessionId}, ${archived}, ${doc.seq}
      WHERE NOT EXISTS (
        SELECT 1 FROM search_deleted_sessions
        WHERE user_id = ${doc.userId} AND session_id = ${doc.sessionId}
      )
      ON CONFLICT (user_id, session_id) DO UPDATE SET
        agent_id = EXCLUDED.agent_id, archived = EXCLUDED.archived, seq = EXCLUDED.seq
      WHERE search_sessions.seq < EXCLUDED.seq
    `;

  const index = Effect.fn("Search.index")(function* (event: Event, userId: string) {
    const sessionId = event.sessionId;
    const seq = event.seq;
    if (sessionId === null || seq === undefined) return;
    const doc: Indexed = { userId, agentId: event.agentId, sessionId, seq, at: event.occurredAt };
    if (event.type === "session.lifecycle.created") {
      const title = titleOf(event.data.metadata.title);
      if (title !== "") yield* put(doc, TITLE_DOC, "title", title);
      if (isArchived(event.data.metadata.archived)) yield* archive(doc, true);
      return;
    }
    if (event.type === "session.metadata.updated") {
      const { title, archived } = event.data.changes;
      if (title !== undefined) yield* put(doc, TITLE_DOC, "title", titleOf(title.to));
      if (archived !== undefined) yield* archive(doc, isArchived(archived.to));
      return;
    }
    if (event.type === "message.cancelled") {
      yield* put(doc, event.data.messageId, "user", "");
      return;
    }
    if (!onMainThread(event)) return;
    if (event.type === "message.queued") {
      const message = event.data.message;
      if (message.kind !== "user.text") return;
      const written = writtenText(message);
      const body =
        written === undefined ? legacyMessage(message.text).text : searchableText(written);
      if (body.trim() !== "") yield* put(doc, message.id, "user", body);
      return;
    }
    if (event.type === "message.created") {
      const { message, state } = event.data;
      if (state === "superseded") return;
      if (message.kind === "assistant.text" && message.text.trim() !== "") {
        yield* put(doc, message.id, "assistant", message.text);
      }
    }
  });

  return handler({
    name: "search",
    types: TYPES,
    handle: (event, { userId }) => index(event, userId),
    history: true,
    deleted: Effect.fn("Search.deleted")(function* (sessionId, { userId, agentId }) {
      yield* sql`
        INSERT INTO search_deleted_sessions (user_id, agent_id, session_id)
        VALUES (${userId}, ${agentId}, ${sessionId})
        ON CONFLICT DO NOTHING
      `;
      yield* sql`DELETE FROM search_docs WHERE user_id = ${userId} AND session_id = ${sessionId}`;
      yield* sql`
        DELETE FROM search_sessions WHERE user_id = ${userId} AND session_id = ${sessionId}
      `;
    }),
    agents: Effect.fn("Search.agents")(function* ({ userId }, agentIds) {
      const gone = agentIds.size === 0 ? sql`true` : sql`agent_id NOT IN ${sql.in([...agentIds])}`;
      yield* sql`DELETE FROM search_docs WHERE user_id = ${userId} AND ${gone}`;
      yield* sql`DELETE FROM search_deleted_sessions WHERE user_id = ${userId} AND ${gone}`;
      yield* sql`DELETE FROM search_sessions WHERE user_id = ${userId} AND ${gone}`;
    }),
  });
});
