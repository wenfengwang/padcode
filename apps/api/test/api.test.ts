import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";

import * as ApiConfig from "../src/config.ts";
import * as Db from "../src/db.ts";
import * as Http from "../src/http.ts";

const databaseUrl = process.env.PADCODE_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PADCODE_TEST_DATABASE_URL must point at a Postgres database the tests may use");
}

const WEB_ORIGIN = "https://web.example";

const DEV_LOGIN = {
  PADCODE_PUBLIC_URL: "http://api.test",
  PADCODE_WEB_URL: "http://web.test",
  PADCODE_DEV_LOGIN: "true",
  PADCODE_DEV_PADDOCK_URL: "http://127.0.0.1:4100/v1",
  PADCODE_DEV_PADDOCK_PROJECT: "prj_dev",
  PADCODE_DEV_PADDOCK_KEY: "pdk_sk_dev",
  PADCODE_VOICE_KEY_SECRET: "00".repeat(32),
};

const layerFailingRoutes = Layer.mergeAll(
  HttpRouter.add(
    "GET",
    "/test/api-error",
    Effect.fail(new Http.ApiError({ status: 409, code: "conflict", message: "Already bound" })),
  ),
  HttpRouter.add("GET", "/test/defect", Effect.die(new Error("boom"))),
);

const layerTestApp = HttpRouter.serve(
  layerFailingRoutes.pipe(Layer.provideMerge(Http.layerRoutes)),
).pipe(
  Layer.provide(Db.layer),
  Layer.provideMerge(NodeHttpServer.layerTest),
  Layer.provide(ApiConfig.layer),
  Layer.provide(
    ConfigProvider.layer(
      ConfigProvider.fromUnknown({
        DATABASE_URL: databaseUrl,
        PADCODE_WEB_ORIGINS: `${WEB_ORIGIN}, https://other.example/`,
        PADCODE_SECRETS_DIR: "/nonexistent",
        ...DEV_LOGIN,
      }),
    ),
  ),
  Layer.provide(NodeServices.layer),
);

const getJson = (request: HttpClientRequest.HttpClientRequest) =>
  Effect.gen(function* () {
    const response = yield* HttpClient.execute(request);
    return { response, body: yield* response.json };
  });

describe("api", () => {
  it.layer(layerTestApp)((it) => {
    it.effect("healthz reports the applied schema version", () =>
      Effect.gen(function* () {
        const { response, body } = yield* getJson(HttpClientRequest.get("/healthz"));
        assert.strictEqual(response.status, 200);
        assert.deepStrictEqual(body, { status: "ok", schemaVersion: 10 });
      }),
    );

    it.effect("unknown routes answer with the JSON error body", () =>
      Effect.gen(function* () {
        const { response, body } = yield* getJson(HttpClientRequest.get("/nope"));
        assert.strictEqual(response.status, 404);
        assert.deepStrictEqual(body, { error: { code: "not_found", message: "Not found" } });
      }),
    );

    it.effect("ApiError and defects map to the JSON error body", () =>
      Effect.gen(function* () {
        const conflict = yield* getJson(HttpClientRequest.get("/test/api-error"));
        assert.strictEqual(conflict.response.status, 409);
        assert.deepStrictEqual(conflict.body, {
          error: { code: "conflict", message: "Already bound" },
        });
        const defect = yield* getJson(HttpClientRequest.get("/test/defect"));
        assert.strictEqual(defect.response.status, 500);
        assert.deepStrictEqual(defect.body, {
          error: { code: "internal", message: "Internal server error" },
        });
      }),
    );

    it.effect("CORS allows the configured web origins with credentials", () =>
      Effect.gen(function* () {
        const preflight = yield* HttpClient.execute(
          HttpClientRequest.make("OPTIONS")("/healthz").pipe(
            HttpClientRequest.setHeaders({
              origin: WEB_ORIGIN,
              "access-control-request-method": "GET",
            }),
          ),
        );
        assert.strictEqual(preflight.status, 204);
        assert.strictEqual(preflight.headers["access-control-allow-origin"], WEB_ORIGIN);
        assert.strictEqual(preflight.headers["access-control-allow-credentials"], "true");
        assert.strictEqual(preflight.headers.vary, "Origin");

        const allowed = yield* HttpClient.execute(
          HttpClientRequest.get("/nope").pipe(
            HttpClientRequest.setHeader("origin", "https://other.example"),
          ),
        );
        assert.strictEqual(allowed.status, 404);
        assert.strictEqual(allowed.headers["access-control-allow-origin"], "https://other.example");

        const denied = yield* HttpClient.execute(
          HttpClientRequest.get("/healthz").pipe(
            HttpClientRequest.setHeader("origin", "https://evil.example"),
          ),
        );
        assert.strictEqual(denied.headers["access-control-allow-origin"], undefined);
        assert.strictEqual(denied.headers.vary, "Origin");
      }),
    );
  });
});

describe("config", () => {
  it.effect("reads unset settings from files in the secrets directory", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      yield* fs.writeFileString(path.join(dir, "DATABASE_URL"), "postgres://from-file/db\n");
      yield* fs.writeFileString(path.join(dir, "PORT"), "9000");
      const config = yield* Effect.provide(
        ApiConfig.ApiConfig.useSync((config) => config),
        ApiConfig.layer.pipe(
          Layer.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({ PADCODE_SECRETS_DIR: dir, PORT: "8081", ...DEV_LOGIN }),
            ),
          ),
        ),
      );
      assert.strictEqual(config.port, 8081);
      assert.deepStrictEqual(config.webOrigins, ["http://web.test"]);
      assert.strictEqual(Redacted.value(config.databaseUrl), "postgres://from-file/db");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("rejects a web origin that is not a URL", () =>
    Effect.gen(function* () {
      const result = yield* ApiConfig.ApiConfig.useSync((config) => config).pipe(
        Effect.provide(
          ApiConfig.layer.pipe(
            Layer.provide(
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({
                  DATABASE_URL: "postgres://localhost/db",
                  PADCODE_WEB_ORIGINS: "https://ok.example, not-an-origin",
                  PADCODE_SECRETS_DIR: "/nonexistent",
                  ...DEV_LOGIN,
                }),
              ),
            ),
          ),
        ),
        Effect.flip,
      );
      assert.include(result.message, "PADCODE_WEB_ORIGINS");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
