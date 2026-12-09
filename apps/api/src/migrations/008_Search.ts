import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE EXTENSION IF NOT EXISTS pg_trgm`;
  yield* sql`
    CREATE TABLE search_docs (
      user_id    text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      agent_id   text NOT NULL,
      session_id text NOT NULL,
      doc_id     text NOT NULL,
      kind       text NOT NULL CHECK (kind IN ('title', 'user', 'assistant')),
      body       text NOT NULL,
      at         timestamptz NOT NULL,
      PRIMARY KEY (user_id, session_id, doc_id)
    )
  `;
  yield* sql`CREATE INDEX search_docs_agent ON search_docs (user_id, agent_id)`;
  yield* sql`CREATE INDEX search_docs_body ON search_docs USING gin (body gin_trgm_ops)`;
  yield* sql`
    CREATE TABLE search_backfills (
      user_id  text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      agent_id text NOT NULL,
      after    bigint NOT NULL DEFAULT 0,
      done     boolean NOT NULL DEFAULT false,
      PRIMARY KEY (user_id, agent_id)
    )
  `;
});
