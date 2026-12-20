import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`ALTER TABLE server_members ADD COLUMN joined_at timestamptz NOT NULL DEFAULT clock_timestamp()`;
  yield* sql`
    ALTER TABLE read_state ADD COLUMN agent_id text,
      ADD COLUMN latest_user_authored_message_at timestamptz
  `;
  yield* sql`
    UPDATE read_state r SET agent_id = c.agent_id FROM stream_cursors c
    WHERE c.user_id = r.user_id AND c.session_id = r.session_id
  `;
});
