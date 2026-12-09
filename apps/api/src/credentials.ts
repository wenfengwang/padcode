import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";

import { ApiConfig, type DevLoginConfig, type PaddockLoginConfig } from "./config.ts";
import { decrypt, deriveKey, encrypt } from "./crypto.ts";
import { ApiError } from "./http.ts";

export interface PaddockCredential {
  readonly baseUrl: string;
  readonly projectId: string;
  readonly credential: Redacted.Redacted;
}

/**
 * How the server acts as a user in Paddock: the Paddock API, the user's bound project and a key
 * for it. The only place that knows how that key is obtained.
 */
export class PaddockCredentials extends Context.Service<
  PaddockCredentials,
  { readonly forUser: (userId: string) => Effect.Effect<PaddockCredential, ApiError> }
>()("@t3tools/padcode-api/credentials/PaddockCredentials") {}

export const DEV_USER_ID = "dev";

const noCredential = new ApiError({
  status: 409,
  code: "no_paddock_credential",
  message: "Sign in again to reconnect Padcode to Paddock",
});

const credentialKey = (login: PaddockLoginConfig) =>
  deriveKey(Redacted.value(login.keySecret), "padcode-paddock-credential");

const credentialAad = (userId: string) => `paddock_credentials:${userId}`;

export const hasIssuedKey = Effect.fn("hasIssuedKey")(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT 1 FROM paddock_credentials WHERE user_id = ${userId}`;
  return rows.length > 0;
});

export const storeIssuedKey = Effect.fn("storeIssuedKey")(function* (
  login: PaddockLoginConfig,
  input: { readonly userId: string; readonly key: string; readonly keyId: string | undefined },
) {
  const sql = yield* SqlClient.SqlClient;
  const ciphertext = encrypt(credentialKey(login), input.key, credentialAad(input.userId));
  yield* sql`
      INSERT INTO paddock_credentials (user_id, key_id, key_ciphertext)
      VALUES (${input.userId}, ${input.keyId ?? null}, ${ciphertext})
      ON CONFLICT (user_id) DO UPDATE
        SET key_id = EXCLUDED.key_id, key_ciphertext = EXCLUDED.key_ciphertext, updated_at = now()
    `;
});

const layerIssuedKeys = (login: PaddockLoginConfig) =>
  Layer.effect(PaddockCredentials)(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const key = credentialKey(login);
      const forUser = Effect.fn("PaddockCredentials.forUser")(function* (userId: string) {
        const [row] = yield* sql<{
          readonly project_id: string;
          readonly key_ciphertext: Uint8Array;
        }>`
          SELECT u.project_id, c.key_ciphertext
          FROM users u JOIN paddock_credentials c USING (user_id)
          WHERE u.user_id = ${userId}
        `.pipe(Effect.orDie);
        if (row === undefined) return yield* noCredential;
        const credential = yield* Effect.try({
          try: () => decrypt(key, row.key_ciphertext, credentialAad(userId)),
          catch: () => noCredential,
        });
        return {
          baseUrl: login.paddockBaseUrl,
          projectId: row.project_id,
          credential: Redacted.make(credential),
        } satisfies PaddockCredential;
      });
      return PaddockCredentials.of({ forUser });
    }),
  );

const layerDev = (login: DevLoginConfig) =>
  Layer.effect(PaddockCredentials)(
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const forUser = Effect.fn("PaddockCredentials.forUser")(function* (userId: string) {
        if (userId !== DEV_USER_ID) return yield* noCredential;
        const [row] = yield* sql<{ readonly project_id: string }>`
          SELECT project_id FROM users WHERE user_id = ${userId}
        `.pipe(Effect.orDie);
        if (row?.project_id !== login.projectId) return yield* noCredential;
        return {
          baseUrl: login.paddockUrl,
          projectId: login.projectId,
          credential: login.apiKey,
        } satisfies PaddockCredential;
      });
      return PaddockCredentials.of({ forUser });
    }),
  );

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ApiConfig;
    return config.login._tag === "Dev" ? layerDev(config.login) : layerIssuedKeys(config.login);
  }),
);
