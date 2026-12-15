import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`DROP TABLE github_pull_requests`;
  yield* sql`
    CREATE TABLE github_pull_requests (
      user_id    text NOT NULL REFERENCES github_accounts (user_id) ON DELETE CASCADE,
      session_id text NOT NULL,
      pr_key     text NOT NULL,
      agent_id   text NOT NULL,
      url        text NOT NULL,
      status     jsonb,
      missing    boolean NOT NULL DEFAULT false,
      read_at    timestamptz,
      changed_at timestamptz,
      failures   integer NOT NULL DEFAULT 0,
      retry_at   timestamptz,
      PRIMARY KEY (user_id, session_id, pr_key)
    )
  `;
});
