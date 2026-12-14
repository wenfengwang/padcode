import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE github_accounts (
      user_id          text PRIMARY KEY REFERENCES users (user_id) ON DELETE CASCADE,
      github_id        bigint NOT NULL,
      login            text NOT NULL,
      scopes           text NOT NULL,
      token_ciphertext bytea NOT NULL,
      token_version    integer NOT NULL DEFAULT 1,
      needs_reconnect  boolean NOT NULL DEFAULT false,
      agents_synced    boolean NOT NULL DEFAULT false,
      sweep_at         timestamptz NOT NULL DEFAULT now(),
      links_at         timestamptz,
      updated_at       timestamptz NOT NULL DEFAULT now()
    )
  `;
  yield* sql`CREATE INDEX github_accounts_sweep_at ON github_accounts (sweep_at)`;
  yield* sql`
    CREATE TABLE github_oauth_states (
      state_hash       bytea PRIMARY KEY,
      user_id          text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      verifier         text NOT NULL,
      client           text NOT NULL CHECK (client IN ('web', 'app')),
      return_to        text,
      app_challenge    text,
      github_id        bigint,
      login            text,
      scopes           text,
      token_ciphertext bytea,
      expires_at       timestamptz NOT NULL
    )
  `;
  yield* sql`
    CREATE TABLE github_pull_requests (
      user_id    text NOT NULL REFERENCES github_accounts (user_id) ON DELETE CASCADE,
      session_id text NOT NULL,
      agent_id   text NOT NULL,
      url        text NOT NULL,
      status     jsonb,
      missing    boolean NOT NULL DEFAULT false,
      read_at    timestamptz,
      changed_at timestamptz,
      failures   integer NOT NULL DEFAULT 0,
      retry_at   timestamptz,
      PRIMARY KEY (user_id, session_id)
    )
  `;
});
