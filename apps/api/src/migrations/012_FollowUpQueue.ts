import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE SEQUENCE queue_revisions`;
  yield* sql`
    CREATE TABLE queue_sessions (
      user_id      text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      session_id   text NOT NULL,
      held         boolean NOT NULL DEFAULT false,
      checked_turn text,
      revision     bigint NOT NULL DEFAULT nextval('queue_revisions'),
      wake_seq     bigint NOT NULL DEFAULT 1,
      handled_seq  bigint NOT NULL DEFAULT 0,
      checked_at   timestamptz,
      lease_until  timestamptz,
      PRIMARY KEY (user_id, session_id)
    )
  `;
  yield* sql`
    CREATE TABLE queued_messages (
      message_id    text PRIMARY KEY,
      user_id       text NOT NULL,
      session_id    text NOT NULL,
      position      bigint NOT NULL,
      text          text NOT NULL,
      metadata      jsonb NOT NULL,
      created_at    timestamptz NOT NULL DEFAULT now(),
      updated_at    timestamptz NOT NULL DEFAULT now(),
      claimed_until timestamptz,
      FOREIGN KEY (user_id, session_id) REFERENCES queue_sessions (user_id, session_id)
        ON DELETE CASCADE
    )
  `;
  yield* sql`CREATE INDEX queued_messages_order ON queued_messages (user_id, session_id, position)`;
  yield* sql`
    CREATE TABLE queued_attachments (
      message_id text NOT NULL REFERENCES queued_messages (message_id) ON DELETE CASCADE,
      index      integer NOT NULL,
      name       text NOT NULL,
      media_type text NOT NULL,
      data       bytea NOT NULL,
      PRIMARY KEY (message_id, index)
    )
  `;
});
