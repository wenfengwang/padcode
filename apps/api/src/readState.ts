import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { ReadState, ReadStateUpdate } from "./contract/readState.ts";
import * as Events from "./events.ts";
import { userPaddock } from "./paddock.ts";
import { listServers } from "./servers.ts";

interface Row {
  readonly session_id: string;
  readonly last_visited_at: string | null;
  readonly marked_unread: boolean;
  readonly latest_user_authored_message_at: Date | null;
}

const toReadState = (row: Row): ReadState => ({
  sessionId: row.session_id,
  lastVisitedAt: row.last_visited_at,
  markedUnread: row.marked_unread,
  ...(row.latest_user_authored_message_at === null
    ? {}
    : { latestUserAuthoredMessageAt: row.latest_user_authored_message_at.toISOString() }),
});

export const list = Effect.fn("ReadState.list")(function* () {
  const user = yield* userPaddock;
  const sql = yield* SqlClient.SqlClient;
  const { data } = yield* listServers(user);
  const rows = yield* sql<Row>`
    SELECT session_id, marked_unread, latest_user_authored_message_at,
      to_char(last_visited_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_visited_at
    FROM read_state WHERE user_id = ${user.userId} AND agent_id = ANY(${data.map(({ agent }) => agent.id)}::text[])
    ORDER BY session_id
  `;
  return rows.map(toReadState);
});

export const record = Effect.fn("ReadState.record")(function* (
  userId: string,
  agentId: string,
  sessionId: string,
  update: ReadStateUpdate & { readonly latestUserAuthoredMessageAt?: string },
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [row] = yield* sql<Row>`
        INSERT INTO read_state (user_id, agent_id, session_id, last_visited_at, marked_unread, latest_user_authored_message_at)
        VALUES (${userId}, ${agentId}, ${sessionId},
          CASE WHEN ${update.lastVisitedAt ?? null}::timestamptz IS NOT NULL
            THEN LEAST(${update.lastVisitedAt ?? null}::timestamptz, now() + interval '5 minutes') END,
          ${update.markedUnread ?? false}, ${update.latestUserAuthoredMessageAt ?? null}::timestamptz)
        ON CONFLICT (user_id, session_id) DO UPDATE SET
          agent_id = EXCLUDED.agent_id,
          last_visited_at = GREATEST(read_state.last_visited_at, EXCLUDED.last_visited_at),
          marked_unread = COALESCE(${update.markedUnread ?? null}::boolean, read_state.marked_unread),
          latest_user_authored_message_at = GREATEST(read_state.latest_user_authored_message_at, EXCLUDED.latest_user_authored_message_at),
          updated_at = now()
        WHERE EXCLUDED.latest_user_authored_message_at IS NULL OR read_state.latest_user_authored_message_at IS NULL
          OR read_state.latest_user_authored_message_at < EXCLUDED.latest_user_authored_message_at
        RETURNING session_id, marked_unread, latest_user_authored_message_at,
          to_char(last_visited_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_visited_at
      `;
      if (!row) return;
      const readState = toReadState(row);
      yield* Events.publish(userId, { type: "readState.changed", readState });
      return readState;
    }),
  );
});
