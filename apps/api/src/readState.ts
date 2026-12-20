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
  readonly pinned_at: Date | null;
  readonly pin_order: string | null;
  readonly active_order: string | null;
  readonly settled_at: Date | null;
  readonly unsettled_at: Date | null;
  readonly snoozed_until: Date | null;
  readonly auto_settle_disabled_at: Date | null;
}

const COLUMNS = `session_id, marked_unread, latest_user_authored_message_at, pinned_at, pin_order,
  active_order, settled_at, unsettled_at, snoozed_until, auto_settle_disabled_at,
  to_char(last_visited_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS last_visited_at`;

const present = <K extends string>(key: K, value: Date | string | null) =>
  (value === null ? {} : { [key]: typeof value === "string" ? value : value.toISOString() }) as {
    readonly [P in K]?: string;
  };

const toReadState = (row: Row): ReadState => ({
  sessionId: row.session_id,
  lastVisitedAt: row.last_visited_at,
  markedUnread: row.marked_unread,
  ...present("latestUserAuthoredMessageAt", row.latest_user_authored_message_at),
  ...present("pinnedAt", row.pinned_at),
  ...present("pinOrder", row.pin_order),
  ...present("activeOrder", row.active_order),
  ...present("settledAt", row.settled_at),
  ...present("unsettledAt", row.unsettled_at),
  ...present("snoozedUntil", row.snoozed_until),
  ...present("autoSettleDisabledAt", row.auto_settle_disabled_at),
});

export const list = Effect.fn("ReadState.list")(function* () {
  const user = yield* userPaddock;
  const sql = yield* SqlClient.SqlClient;
  const { data } = yield* listServers(user);
  const rows = yield* sql<Row>`
    SELECT ${sql.unsafe(COLUMNS)}
    FROM read_state WHERE user_id = ${user.userId} AND agent_id = ANY(${data.map(({ agent }) => agent.id)}::text[])
    ORDER BY session_id
  `;
  return rows.map(toReadState);
});

/** The user's read state of these sessions, by session id; a session they never touched is absent. */
export const read = Effect.fn("ReadState.read")(function* (
  userId: string,
  sessionIds: ReadonlyArray<string>,
) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<Row>`
    SELECT ${sql.unsafe(COLUMNS)}
    FROM read_state WHERE user_id = ${userId} AND session_id = ANY(${sessionIds}::text[])
  `;
  return new Map(rows.map((row) => [row.session_id, toReadState(row)]));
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
        INSERT INTO read_state (user_id, agent_id, session_id, last_visited_at, marked_unread,
          latest_user_authored_message_at, pinned_at, pin_order, active_order, settled_at,
          unsettled_at, snoozed_until, auto_settle_disabled_at)
        VALUES (${userId}, ${agentId}, ${sessionId},
          CASE WHEN ${update.lastVisitedAt ?? null}::timestamptz IS NOT NULL
            THEN LEAST(${update.lastVisitedAt ?? null}::timestamptz, now() + interval '5 minutes') END,
          ${update.markedUnread ?? false}, ${update.latestUserAuthoredMessageAt ?? null}::timestamptz,
          CASE WHEN ${update.pinned === true}::boolean THEN now() END,
          ${update.pinOrder ?? null}, ${update.activeOrder ?? null},
          CASE WHEN ${update.settled === true}::boolean THEN now() END,
          CASE WHEN ${update.unsettled === true}::boolean THEN now() END,
          ${update.snoozedUntil ?? null}::timestamptz,
          CASE WHEN ${update.autoSettle === false}::boolean THEN now() END)
        ON CONFLICT (user_id, session_id) DO UPDATE SET
          agent_id = EXCLUDED.agent_id,
          last_visited_at = GREATEST(read_state.last_visited_at, EXCLUDED.last_visited_at),
          marked_unread = COALESCE(${update.markedUnread ?? null}::boolean, read_state.marked_unread),
          latest_user_authored_message_at = GREATEST(read_state.latest_user_authored_message_at, EXCLUDED.latest_user_authored_message_at),
          pinned_at = CASE WHEN ${update.pinned !== undefined}::boolean
            THEN EXCLUDED.pinned_at ELSE read_state.pinned_at END,
          pin_order = CASE WHEN ${update.pinOrder !== undefined}::boolean
            THEN EXCLUDED.pin_order ELSE read_state.pin_order END,
          active_order = CASE WHEN ${update.activeOrder !== undefined}::boolean
            THEN EXCLUDED.active_order ELSE read_state.active_order END,
          settled_at = CASE WHEN ${update.settled !== undefined}::boolean
            THEN EXCLUDED.settled_at ELSE read_state.settled_at END,
          unsettled_at = COALESCE(EXCLUDED.unsettled_at, read_state.unsettled_at),
          snoozed_until = CASE WHEN ${update.snoozedUntil !== undefined}::boolean
            THEN EXCLUDED.snoozed_until ELSE read_state.snoozed_until END,
          auto_settle_disabled_at = CASE WHEN ${update.autoSettle !== undefined}::boolean
            THEN EXCLUDED.auto_settle_disabled_at ELSE read_state.auto_settle_disabled_at END,
          updated_at = now()
        WHERE EXCLUDED.latest_user_authored_message_at IS NULL OR read_state.latest_user_authored_message_at IS NULL
          OR read_state.latest_user_authored_message_at < EXCLUDED.latest_user_authored_message_at
        RETURNING ${sql.unsafe(COLUMNS)}
      `;
      if (!row) return;
      const readState = toReadState(row);
      yield* Events.publish(userId, { type: "readState.changed", readState });
      return readState;
    }),
  );
});

/**
 * Settles the session in the user's own list at the time `decide` gives from their read state,
 * clearing their snooze; nothing when it gives null. The row stays locked while `decide` runs, so
 * a change the user made since an earlier read is decided on instead of overwritten.
 */
export const settle = Effect.fn("ReadState.settle")(function* (
  userId: string,
  agentId: string,
  sessionId: string,
  decide: (readState: ReadState | undefined) => string | null,
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [current] = yield* sql<Row>`
        SELECT ${sql.unsafe(COLUMNS)} FROM read_state
        WHERE user_id = ${userId} AND session_id = ${sessionId} FOR UPDATE
      `;
      const settledAt = decide(current === undefined ? undefined : toReadState(current));
      if (settledAt === null) return false;
      const [row] = yield* sql<Row>`
        INSERT INTO read_state (user_id, agent_id, session_id, settled_at)
        VALUES (${userId}, ${agentId}, ${sessionId}, ${settledAt}::timestamptz)
        ON CONFLICT (user_id, session_id) DO UPDATE SET
          agent_id = EXCLUDED.agent_id, settled_at = EXCLUDED.settled_at, snoozed_until = NULL,
          updated_at = now()
        WHERE ${current !== undefined}::boolean
        RETURNING ${sql.unsafe(COLUMNS)}
      `;
      if (!row) return false;
      yield* Events.publish(userId, { type: "readState.changed", readState: toReadState(row) });
      return true;
    }),
  );
});
