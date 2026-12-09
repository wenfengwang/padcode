import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

export default Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    CREATE TABLE push_devices (
      device_id   text PRIMARY KEY,
      user_id     text NOT NULL REFERENCES users (user_id) ON DELETE CASCADE,
      platform    text NOT NULL CHECK (platform IN ('ios', 'android')),
      token       text NOT NULL,
      app_id      text NOT NULL,
      environment text CHECK (environment IN ('sandbox', 'production')),
      device_name text,
      app_version text,
      created_at  timestamptz NOT NULL DEFAULT now(),
      updated_at  timestamptz NOT NULL DEFAULT now(),
      UNIQUE (platform, token)
    )
  `;
  yield* sql`CREATE INDEX push_devices_user_idx ON push_devices (user_id, updated_at)`;
  yield* sql`
    CREATE TABLE push_deliveries (
      event_id     text NOT NULL,
      device_id    text NOT NULL REFERENCES push_devices (device_id) ON DELETE CASCADE,
      outcome      text NOT NULL,
      delivered_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (event_id, device_id)
    )
  `;
  yield* sql`CREATE INDEX push_deliveries_delivered_idx ON push_deliveries (delivered_at)`;
});
