import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE stream_leases (
      user_id    text PRIMARY KEY REFERENCES users (user_id) ON DELETE CASCADE,
      owner      text NOT NULL,
      fence      bigint NOT NULL,
      expires_at timestamptz NOT NULL,
      failures   integer NOT NULL DEFAULT 0
    )
  `;
  yield* sql`
    CREATE TABLE stream_cursors (
      user_id  text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      agent_id text NOT NULL,
      seq      bigint NOT NULL,
      PRIMARY KEY (user_id, agent_id)
    )
  `;
  yield* sql`
    CREATE TABLE session_titles (
      user_id    text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      session_id text NOT NULL,
      PRIMARY KEY (user_id, session_id)
    )
  `;
});
