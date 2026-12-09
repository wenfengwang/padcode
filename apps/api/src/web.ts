import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerRespondable from "effect/http/HttpServerRespondable";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpStaticServer from "effect/http/HttpStaticServer";

import type { WebConfig } from "./config.ts";

const IMMUTABLE = "public, max-age=31536000, immutable";

const HTML_HEADERS = {
  "content-security-policy": "frame-ancestors 'none'",
  "x-frame-options": "DENY",
};

export const requestHost = (request: HttpServerRequest.HttpServerRequest) =>
  (request.headers.host ?? "").replace(/:\d+$/, "").toLowerCase();

/**
 * The built web app in `config.dir`, for requests to the web host: its files, and `index.html` for
 * any other page path (the app routes on the client). Vite's hashed `assets/` are cached for good;
 * everything else is revalidated, so a deploy takes effect on the next load.
 */
export const make = Effect.fnUntraced(function* (config: WebConfig) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const index = path.join(config.dir, "index.html");
  if (!(yield* fs.exists(index))) {
    return yield* Effect.die(new Error(`PADCODE_WEB_DIR has no index.html (${index})`));
  }
  const serve = (yield* HttpStaticServer.make({ root: config.dir, spa: true })).pipe(
    Effect.catch(HttpServerRespondable.toResponse),
  );
  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (request.method !== "GET" && request.method !== "HEAD") {
      return HttpServerResponse.empty({ status: 405, headers: { allow: "GET, HEAD" } });
    }
    const response = yield* serve;
    const html = response.headers["content-type"]?.startsWith("text/html") === true;
    const asset = !html && response.status < 400 && request.url.startsWith("/assets/");
    return HttpServerResponse.setHeaders(response, {
      "cache-control": asset ? IMMUTABLE : "no-cache",
      ...(html ? HTML_HEADERS : {}),
    });
  });
});
