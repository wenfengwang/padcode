import * as ByteSize from "effect/ByteSize";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";

import * as Auth from "./auth.ts";
import * as AutoSettle from "./autoSettle.ts";
import {
  applyWorkspacesPatch,
  MAX_SETTINGS_BYTES,
  SETTINGS_CURSOR_HEADER,
  SETTINGS_SCHEMA_VERSION,
  Settings,
  WorkspacesPatch,
} from "./contract/settings.ts";
import { SPEECH_MAX_OPTIONS_BYTES } from "./contract/voice.ts";
import * as Events from "./events.ts";
import { ApiError } from "./http.ts";
import { providerLanguage } from "./voice/providers.ts";

const headersAt = (cursor: number) => ({
  "cache-control": "no-store",
  [SETTINGS_CURSOR_HEADER]: String(cursor),
});

const decodeSettings = Schema.decodeUnknownEffect(Settings);
const isDatabaseText = (text: string) => text.isWellFormed() && !text.includes("\0");
const decodePatch = Schema.decodeUnknownEffect(
  Settings.check(
    Schema.makeFilter(
      ({ speechLanguage }) =>
        providerLanguage(speechLanguage) === speechLanguage || "Unsupported recognition language",
    ),
    Schema.makeFilter(
      ({ speechCustomWords }) =>
        speechCustomWords.every(
          ({ term, aliases }) => isDatabaseText(term) && aliases.every(isDatabaseText),
        ) || "Dictionary terms and aliases must be valid Unicode without null characters",
    ),
  ),
);
const decodeWorkspacesPatch = Schema.decodeUnknownEffect(WorkspacesPatch);
const Json = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownEffect(Json);
const encodeJson = Schema.encodeEffect(Json);

const isKnownKey = (key: string) => Object.hasOwn(Settings.fields, key);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const invalid = (message: string) =>
  new ApiError({ status: 400, code: "invalid_settings", message });

const toSettings = (stored: unknown) =>
  decodeSettings(isObject(stored) ? stored : {}).pipe(Effect.orDie);

const SET_AT_KEYS = {
  defaultTheme: "defaultThemeSetAt",
  defaultAppearance: "defaultAppearanceSetAt",
} as const;

/** Later than `now` and than every set time `stored` holds, so set times follow the saves. */
const setTimeAfter = (now: number, stored: Record<string, unknown>): string => {
  const latest = Math.max(
    0,
    ...Object.values(SET_AT_KEYS).map((key) => Date.parse(String(stored[key] ?? "")) || 0),
  );
  return DateTime.formatIso(DateTime.makeUnsafe(Math.max(now, latest + 1)));
};

const layerGet = HttpRouter.add(
  "GET",
  "/settings",
  Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ readonly settings: unknown; readonly seq: string | null }>`
      SELECT
        (SELECT settings FROM user_settings WHERE user_id = ${user.userId}) AS settings,
        (SELECT seq FROM user_event_cursors WHERE user_id = ${user.userId}) AS seq
    `;
    const settings = yield* toSettings(row?.settings);
    return HttpServerResponse.jsonUnsafe(settings, { headers: headersAt(Number(row?.seq ?? 0)) });
  }),
);

const readBody = Effect.fn("readSettingsBody")(function* (maxBytes: number) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const invalidBody = () => invalid(`The body must be a JSON object under ${maxBytes} bytes`);
  const bytes = yield* request.arrayBuffer.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(maxBytes)),
    Effect.mapError(invalidBody),
  );
  const body = yield* decodeJson(new TextDecoder().decode(bytes)).pipe(
    Effect.mapError(invalidBody),
  );
  if (!isObject(body)) return yield* invalid("The body must be a JSON object");
  return { body, byteLength: bytes.byteLength };
});

const saveSettings = Effect.fn("saveSettings")(function* (
  change: (stored: Record<string, unknown>, now: number) => Record<string, unknown>,
) {
  const user = yield* Auth.CurrentUser;
  const sql = yield* SqlClient.SqlClient;
  const { settings, cursor } = yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO user_settings (user_id, schema_version, settings)
        VALUES (${user.userId}, ${SETTINGS_SCHEMA_VERSION}, '{}'::jsonb)
        ON CONFLICT (user_id) DO NOTHING
      `;
      const [row] = yield* sql<{ readonly settings: unknown }>`
        SELECT settings FROM user_settings WHERE user_id = ${user.userId} FOR UPDATE
      `;
      const next = change(
        isObject(row?.settings) ? row.settings : {},
        yield* Clock.currentTimeMillis,
      );
      const json = yield* encodeJson(next).pipe(Effect.orDie);
      // Keep the existing stored-document limit in UTF-16 units; only the dictionary has its own bound.
      if (json.length > MAX_SETTINGS_BYTES) {
        const { speechCustomWords: _, ...other } = next;
        const general = yield* encodeJson(other).pipe(Effect.orDie);
        if (general.length > MAX_SETTINGS_BYTES)
          return yield* invalid(
            `Settings excluding the dictionary are limited to ${MAX_SETTINGS_BYTES} characters`,
          );
      }
      yield* sql`
        UPDATE user_settings
        SET settings = ${json}::jsonb, schema_version = ${SETTINGS_SCHEMA_VERSION},
          updated_at = now()
        WHERE user_id = ${user.userId}
      `;
      const settings = yield* toSettings(next);
      yield* AutoSettle.recordRuleSwitches(user.userId, yield* toSettings(row?.settings), settings);
      const cursor = yield* Events.publish(user.userId, { type: "settings.changed", settings });
      return { settings, cursor };
    }),
  );
  return HttpServerResponse.jsonUnsafe(settings, { headers: headersAt(cursor) });
});

const layerPatch = HttpRouter.add(
  "PATCH",
  "/settings",
  Effect.gen(function* () {
    const { body: changes, byteLength } = yield* readBody(
      MAX_SETTINGS_BYTES + SPEECH_MAX_OPTIONS_BYTES,
    );
    const unknown = Object.keys(changes).filter((key) => !isKnownKey(key));
    if (unknown.length > 0) return yield* invalid(`Unknown settings: ${unknown.join(", ")}`);
    const stamped = Object.values(SET_AT_KEYS).filter((key) => Object.hasOwn(changes, key));
    if (stamped.length > 0) return yield* invalid(`Set by the server: ${stamped.join(", ")}`);
    if (Object.hasOwn(changes, "workspaces")) {
      return yield* invalid("Workspaces change through PATCH /settings/workspaces");
    }
    const { speechCustomWords } = yield* decodePatch(changes, { onExcessProperty: "error" }).pipe(
      Effect.mapError((error) => invalid(error.message)),
    );
    if (byteLength > MAX_SETTINGS_BYTES) {
      const dictionary =
        speechCustomWords.length === 0
          ? ""
          : yield* encodeJson(speechCustomWords).pipe(Effect.orDie);
      if (byteLength - Buffer.byteLength(dictionary) > MAX_SETTINGS_BYTES)
        return yield* invalid(
          `Settings excluding the dictionary are limited to ${MAX_SETTINGS_BYTES} bytes`,
        );
    }
    return yield* saveSettings((stored, now) => {
      const setAt = setTimeAfter(now, stored);
      const next: Record<string, unknown> = { ...stored, ...changes };
      for (const [key, setAtKey] of Object.entries(SET_AT_KEYS)) {
        if (Object.hasOwn(changes, key)) next[setAtKey] = setAt;
      }
      return next;
    });
  }),
);

const layerPatchWorkspaces = HttpRouter.add(
  "PATCH",
  "/settings/workspaces",
  Effect.gen(function* () {
    const patch = yield* readBody(MAX_SETTINGS_BYTES).pipe(
      Effect.flatMap(({ body }) =>
        decodeWorkspacesPatch(body, { onExcessProperty: "error" }).pipe(
          Effect.mapError((error) => invalid(error.message)),
        ),
      ),
    );
    return yield* saveSettings((stored) => ({
      ...stored,
      workspaces: applyWorkspacesPatch(
        isObject(stored.workspaces) ? (stored.workspaces as Record<string, object>) : {},
        patch,
      ),
    }));
  }),
);

export const layer = Layer.mergeAll(layerGet, layerPatch, layerPatchWorkspaces).pipe(
  Layer.provide(Auth.layerMiddleware),
);
