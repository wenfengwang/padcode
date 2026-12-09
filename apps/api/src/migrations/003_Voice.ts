import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE voice_settings (
      user_id        text PRIMARY KEY REFERENCES users (user_id) ON DELETE CASCADE,
      provider       text NOT NULL CHECK (provider IN ('openai', 'xai', 'openrouter')),
      model          text NOT NULL,
      key_ciphertext bytea NOT NULL,
      updated_at     timestamptz NOT NULL DEFAULT now()
    )
  `;
});
