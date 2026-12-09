import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";

import * as Auth from "./auth.ts";
import { SETTINGS_SCHEMA_VERSION, Settings } from "./contract/settings.ts";
import * as Events from "./events.ts";
import { ApiError } from "./http.ts";

const noStore = { "cache-control": "no-store" };

const decodeStored = Schema.decodeUnknownEffect(Settings);
const decodePatch = Schema.decodeUnknownEffect(Settings);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const isKnownKey = (key: string) => Object.hasOwn(Settings.fields, key);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalid = (message: string) =>
  new ApiError({ status: 400, code: "invalid_settings", message });

const toSettings = (stored: unknown) =>
  decodeStored(isObject(stored) ? stored : {}).pipe(Effect.orDie);

const layerGet = HttpRouter.add(
  "GET",
  "/settings",
  Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ readonly settings: unknown }>`
      SELECT settings FROM user_settings WHERE user_id = ${user.userId}
    `;
    const settings = yield* toSettings(row?.settings);
    return HttpServerResponse.jsonUnsafe(settings, { headers: noStore });
  }),
);

/**
 * `PATCH /settings`: see `SettingsPatch`. The row is locked while the patch merges, so concurrent
 * patches of different keys all land; for one key the last write wins.
 */
const layerPatch = HttpRouter.add(
  "PATCH",
  "/settings",
  Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const sql = yield* SqlClient.SqlClient;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const body = yield* request.json.pipe(
      Effect.mapError(() => invalid("The body must be a JSON object")),
    );
    if (!isObject(body)) return yield* invalid("The body must be a JSON object");
    const unknown = Object.keys(body).filter((key) => !isKnownKey(key));
    if (unknown.length > 0) return yield* invalid(`Unknown settings: ${unknown.join(", ")}`);
    const changes = Object.fromEntries(Object.entries(body).filter(([, value]) => value !== null));
    const resets = Object.keys(body).filter((key) => body[key] === null);
    yield* decodePatch(changes).pipe(Effect.mapError((error) => invalid(error.message)));

    const settings = yield* sql.withTransaction(
      Effect.gen(function* () {
        yield* sql`
          INSERT INTO user_settings (user_id, schema_version, settings)
          VALUES (${user.userId}, ${SETTINGS_SCHEMA_VERSION}, '{}'::jsonb)
          ON CONFLICT (user_id) DO NOTHING
        `;
        const [row] = yield* sql<{ readonly settings: unknown }>`
          SELECT settings FROM user_settings WHERE user_id = ${user.userId} FOR UPDATE
        `;
        const stored = isObject(row?.settings) ? row.settings : {};
        const next: Record<string, unknown> = Object.fromEntries(
          Object.entries(stored).filter(([key]) => isKnownKey(key) && !resets.includes(key)),
        );
        Object.assign(next, changes);
        const json = yield* encodeJson(next).pipe(Effect.orDie);
        yield* sql`
          UPDATE user_settings
          SET settings = ${json}::jsonb, schema_version = ${SETTINGS_SCHEMA_VERSION},
            updated_at = now()
          WHERE user_id = ${user.userId}
        `;
        const settings = yield* toSettings(next);
        yield* Events.publish(user.userId, { type: "settings.changed", settings });
        return settings;
      }),
    );
    return HttpServerResponse.jsonUnsafe(settings, { headers: noStore });
  }),
);

export const layer = Layer.mergeAll(layerGet, layerPatch).pipe(Layer.provide(Auth.layerMiddleware));
