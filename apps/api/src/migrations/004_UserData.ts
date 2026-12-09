import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE user_settings (
      user_id        text PRIMARY KEY REFERENCES users (user_id) ON DELETE CASCADE,
      schema_version integer NOT NULL,
      settings       jsonb NOT NULL,
      updated_at     timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`
    CREATE TABLE read_state (
      user_id         text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      session_id      text NOT NULL,
      last_visited_at timestamptz,
      marked_unread   boolean NOT NULL DEFAULT false,
      updated_at      timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, session_id)
    )
  `;
  yield* sql`
    CREATE TABLE user_event_cursors (
      user_id text PRIMARY KEY REFERENCES users (user_id) ON DELETE CASCADE,
      seq     bigint NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE user_events (
      user_id    text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      seq        bigint NOT NULL,
      event      jsonb NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (user_id, seq)
    )
  `;
});
