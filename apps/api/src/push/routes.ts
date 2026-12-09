import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";

import * as Auth from "../auth.ts";
import { ApiConfig } from "../config.ts";
import { type PushDevice, RegisterPushDevice } from "../contract/push.ts";
import { randomToken } from "../crypto.ts";
import { ApiError } from "../http.ts";

const MAX_DEVICES = 20;

const noStore = { "cache-control": "no-store" };

interface DeviceRow {
  readonly device_id: string;
  readonly platform: "ios" | "android";
  readonly app_id: string;
  readonly environment: "sandbox" | "production" | null;
  readonly device_name: string | null;
  readonly app_version: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

const toDevice = (row: DeviceRow): PushDevice => ({
  id: row.device_id,
  platform: row.platform,
  appId: row.app_id,
  environment: row.environment,
  deviceName: row.device_name,
  appVersion: row.app_version,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
});

const layerList = HttpRouter.add(
  "GET",
  "/push/devices",
  Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const sql = yield* SqlClient.SqlClient;
    const rows = yield* sql<DeviceRow>`
      SELECT device_id, platform, app_id, environment, device_name, app_version,
        to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
        to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
      FROM push_devices WHERE user_id = ${user.userId}
      ORDER BY updated_at DESC
    `;
    return HttpServerResponse.jsonUnsafe({ devices: rows.map(toDevice) }, { headers: noStore });
  }),
);

const layerRegister = HttpRouter.add(
  "POST",
  "/push/devices",
  Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const sql = yield* SqlClient.SqlClient;
    const config = yield* ApiConfig;
    const input = yield* HttpServerRequest.schemaBodyJson(RegisterPushDevice, {
      onExcessProperty: "error",
    }).pipe(
      Effect.mapError(
        () =>
          new ApiError({
            status: 400,
            code: "invalid_push_device",
            message:
              "Expected {platform: ios, token: hex, appId, environment: sandbox|production} or {platform: android, token, appId}, with optional deviceName and appVersion",
          }),
      ),
    );
    const environment = input.platform === "ios" ? input.environment : null;
    const token = input.platform === "ios" ? input.token.toLowerCase() : input.token;
    if (
      input.platform === "ios" &&
      Option.isSome(config.apns) &&
      !config.apns.value.bundleIds.includes(input.appId)
    ) {
      return yield* new ApiError({
        status: 400,
        code: "unsupported_app",
        message: "This server does not push to that iOS bundle id",
      });
    }
    const device = yield* sql.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* sql<DeviceRow>`
          INSERT INTO push_devices
            (device_id, user_id, platform, token, app_id, environment, device_name, app_version)
          VALUES (${`pdv_${randomToken(16)}`}, ${user.userId}, ${input.platform}, ${token},
            ${input.appId}, ${environment}, ${input.deviceName ?? null}, ${input.appVersion ?? null})
          ON CONFLICT (platform, token) DO UPDATE SET
            user_id = EXCLUDED.user_id,
            app_id = EXCLUDED.app_id,
            environment = EXCLUDED.environment,
            device_name = EXCLUDED.device_name,
            app_version = EXCLUDED.app_version,
            updated_at = now()
          RETURNING device_id, platform, app_id, environment, device_name, app_version,
            to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
            to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS updated_at
        `;
        yield* sql`
          DELETE FROM push_devices WHERE device_id IN (
            SELECT device_id FROM push_devices WHERE user_id = ${user.userId}
            ORDER BY updated_at DESC, device_id OFFSET ${MAX_DEVICES}
          )
        `;
        return toDevice(row!);
      }),
    );
    return HttpServerResponse.jsonUnsafe(device, { headers: noStore });
  }),
);

const layerDelete = HttpRouter.add(
  "DELETE",
  "/push/devices/:deviceId",
  Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const sql = yield* SqlClient.SqlClient;
    const { deviceId } = yield* HttpRouter.params;
    const deleted = yield* sql`
      DELETE FROM push_devices WHERE user_id = ${user.userId} AND device_id = ${deviceId ?? ""}
      RETURNING device_id
    `;
    if (deleted.length === 0) {
      return yield* new ApiError({ status: 404, code: "not_found", message: "No such device" });
    }
    return HttpServerResponse.empty({ status: 204 });
  }),
);

export const layer = Layer.mergeAll(layerList, layerRegister, layerDelete).pipe(
  Layer.provide(Auth.layerMiddleware),
);
