import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";

import { ApiConfig, type DevLoginConfig, type PaddockLoginConfig } from "./config.ts";
import { decrypt, encrypt } from "./crypto.ts";
import { ApiError } from "./http.ts";

export interface PaddockCredential {
  readonly baseUrl: string;
  readonly projectId: string;
  readonly apiKey: Redacted.Redacted;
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
  status: 401,
  code: "no_paddock_credential",
  message: "Sign in again to reconnect Padcode to Paddock",
});

export const hasIssuedKey = Effect.fn("hasIssuedKey")(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`SELECT 1 FROM paddock_credentials WHERE user_id = ${userId}`;
  return rows.length > 0;
});

/** Stores the project key cloud-api `/apps/connect` issued for the user, replacing the previous. */
export const storeIssuedKey = Effect.fn("storeIssuedKey")(function* (
  login: PaddockLoginConfig,
  input: { readonly userId: string; readonly key: string; readonly keyId: string | undefined },
) {
  const sql = yield* SqlClient.SqlClient;
  const ciphertext = encrypt(Redacted.value(login.keySecret), input.key, input.userId);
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
        return {
          baseUrl: login.paddockBaseUrl,
          projectId: row.project_id,
          apiKey: Redacted.make(
            decrypt(Redacted.value(login.keySecret), row.key_ciphertext, userId),
          ),
        } satisfies PaddockCredential;
      });
      return PaddockCredentials.of({ forUser });
    }),
  );

const layerDev = (login: DevLoginConfig) => {
  const credential: PaddockCredential = {
    baseUrl: login.paddockUrl,
    projectId: login.projectId,
    apiKey: login.apiKey,
  };
  const forUser = Effect.fn("PaddockCredentials.forUser")(function* (userId: string) {
    if (userId !== DEV_USER_ID) return yield* noCredential;
    return credential;
  });
  return Layer.succeed(PaddockCredentials)(PaddockCredentials.of({ forUser }));
};

export const layer = Layer.unwrap(
  Effect.gen(function* () {
    const config = yield* ApiConfig;
    return config.login._tag === "Dev" ? layerDev(config.login) : layerIssuedKeys(config.login);
  }),
);
