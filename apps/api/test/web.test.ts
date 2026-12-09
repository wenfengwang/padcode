import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
// @effect-diagnostics-next-line nodeBuiltinImport:off
import * as NodeHttp from "node:http";

import * as ApiConfig from "../src/config.ts";
import * as Db from "../src/db.ts";
import * as Http from "../src/http.ts";

const databaseUrl = process.env.PADCODE_TEST_DATABASE_URL;
if (!databaseUrl) {
  throw new Error("PADCODE_TEST_DATABASE_URL must point at a Postgres database the tests may use");
}

const INDEX = "<!doctype html><title>Padcode</title>";
const ASSET = "export const app = 1;";

const env = (webDir: string) => ({
  DATABASE_URL: databaseUrl,
  PADCODE_SECRETS_DIR: "/nonexistent",
  PADCODE_PUBLIC_URL: "http://api.test",
  PADCODE_WEB_URL: "http://web.test",
  PADCODE_WEB_HOST: "Web.Test",
  PADCODE_WEB_DIR: webDir,
  PADCODE_DEV_LOGIN: "true",
  PADCODE_DEV_PADDOCK_URL: "http://127.0.0.1:4100/v1",
  PADCODE_DEV_PADDOCK_PROJECT: "prj_dev",
  PADCODE_DEV_PADDOCK_KEY: "pdk_sk_dev",
  PADCODE_VOICE_KEY_SECRET: "00".repeat(32),
});

const layerTestServer = HttpServer.layerTestClient.pipe(
  Layer.provide(NodeHttpClient.layerNodeHttp),
  Layer.provideMerge(NodeHttpServer.layer(NodeHttp.createServer, { port: 0, host: "127.0.0.1" })),
);

const layerTestApp = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const dir = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(path.join(dir, "assets"));
    yield* fs.writeFileString(path.join(dir, "index.html"), INDEX);
    yield* fs.writeFileString(path.join(dir, "assets", "index-Bx3kQ9aZ.js"), ASSET);
    yield* fs.writeFileString(path.join(dir, "favicon.ico"), "ico");
    return HttpRouter.serve(Http.layerRoutes).pipe(
      Layer.provide(Db.layer),
      Layer.provideMerge(layerTestServer),
      Layer.provide(ApiConfig.layer),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(env(dir)))),
    );
  }),
).pipe(Layer.provide(NodeServices.layer));

const onHost = (host: string, request: HttpClientRequest.HttpClientRequest) =>
  HttpClient.execute(request.pipe(HttpClientRequest.setHeader("host", host)));

const html = (url: string) =>
  HttpClientRequest.get(url).pipe(HttpClientRequest.setHeader("accept", "text/html"));

describe("web host", () => {
  it.layer(layerTestApp)((it) => {
    it.effect("serves index.html at the root with HTML headers", () =>
      Effect.gen(function* () {
        const response = yield* onHost("web.test", html("/"));
        assert.strictEqual(response.status, 200);
        assert.strictEqual(yield* response.text, INDEX);
        assert.match(response.headers["content-type"] ?? "", /^text\/html/);
        assert.strictEqual(response.headers["cache-control"], "no-cache");
        assert.strictEqual(response.headers["x-frame-options"], "DENY");
        assert.strictEqual(response.headers["x-content-type-options"], "nosniff");
      }),
    );

    it.effect("answers a deep link with index.html", () =>
      Effect.gen(function* () {
        const response = yield* onHost("web.test:443", html("/threads/agt_1/ses_2?tab=files"));
        assert.strictEqual(response.status, 200);
        assert.strictEqual(yield* response.text, INDEX);
      }),
    );

    it.effect("serves hashed assets as immutable and other files revalidated", () =>
      Effect.gen(function* () {
        const asset = yield* onHost("web.test", HttpClientRequest.get("/assets/index-Bx3kQ9aZ.js"));
        assert.strictEqual(asset.status, 200);
        assert.strictEqual(yield* asset.text, ASSET);
        assert.match(asset.headers["content-type"] ?? "", /^text\/javascript/);
        assert.strictEqual(asset.headers["cache-control"], "public, max-age=31536000, immutable");
        assert.strictEqual(asset.headers["x-frame-options"], undefined);

        const icon = yield* onHost("web.test", HttpClientRequest.get("/favicon.ico"));
        assert.strictEqual(icon.status, 200);
        assert.strictEqual(icon.headers["cache-control"], "no-cache");
      }),
    );

    it.effect("answers 404 for a missing file and does not fall back to the API", () =>
      Effect.gen(function* () {
        const missing = yield* onHost("web.test", html("/assets/gone-AAAAAAAA.js"));
        assert.strictEqual(missing.status, 404);
        assert.strictEqual(missing.headers["cache-control"], "no-cache");

        const healthz = yield* onHost("web.test", HttpClientRequest.get("/healthz"));
        assert.strictEqual(healthz.status, 404);

        const traversal = yield* onHost(
          "web.test",
          HttpClientRequest.get("/..%2f..%2fetc%2fpasswd"),
        );
        assert.strictEqual(traversal.status, 404);
      }),
    );

    it.effect("accepts only GET and HEAD", () =>
      Effect.gen(function* () {
        const post = yield* onHost("web.test", HttpClientRequest.post("/auth/logout"));
        assert.strictEqual(post.status, 405);
        assert.strictEqual(post.headers.allow, "GET, HEAD");

        const head = yield* onHost(
          "web.test",
          HttpClientRequest.head("/").pipe(HttpClientRequest.setHeader("accept", "text/html")),
        );
        assert.strictEqual(head.status, 200);
      }),
    );

    it.effect("serves the API on every other host", () =>
      Effect.gen(function* () {
        const response = yield* onHost("api.test", HttpClientRequest.get("/healthz"));
        assert.strictEqual(response.status, 200);
        assert.strictEqual(((yield* response.json) as { status: string }).status, "ok");
      }),
    );
  });
});

describe("web config", () => {
  const load = (overrides: Record<string, string>) =>
    ApiConfig.ApiConfig.useSync((config) => config).pipe(
      Effect.provide(
        ApiConfig.layer.pipe(
          Layer.provide(
            ConfigProvider.layer(ConfigProvider.fromUnknown({ ...env("/srv/web"), ...overrides })),
          ),
        ),
      ),
    );

  it.effect("needs PADCODE_WEB_DIR with PADCODE_WEB_HOST", () =>
    Effect.gen(function* () {
      const { PADCODE_WEB_DIR: _, ...rest } = env("/srv/web");
      const error = yield* ApiConfig.ApiConfig.useSync((config) => config).pipe(
        Effect.provide(
          ApiConfig.layer.pipe(
            Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown(rest))),
          ),
        ),
        Effect.flip,
      );
      assert.include(error.message, "PADCODE_WEB_DIR");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("refuses the API host as the web host", () =>
    Effect.gen(function* () {
      const error = yield* load({ PADCODE_WEB_HOST: "api.test" }).pipe(Effect.flip);
      assert.include(error.message, "PADCODE_WEB_HOST");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("needs the web host to be PADCODE_WEB_URL's host", () =>
    Effect.gen(function* () {
      const error = yield* load({ PADCODE_WEB_HOST: "other.test" }).pipe(Effect.flip);
      assert.include(error.message, "PADCODE_WEB_URL");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps app-scheme origins such as the desktop app's", () =>
    Effect.gen(function* () {
      const config = yield* load({ PADCODE_WEB_ORIGINS: "t3code://app, t3code-dev://app/" });
      assert.deepStrictEqual(config.webOrigins, [
        "t3code://app",
        "t3code-dev://app",
        "http://web.test",
      ]);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("lowercases the web host", () =>
    Effect.gen(function* () {
      const config = yield* load({});
      assert.deepStrictEqual(config.web._tag === "Some" ? config.web.value : undefined, {
        host: "web.test",
        dir: "/srv/web",
      });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
