import { PaddockError } from "@paddockai/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Mime from "effect/http/Mime";

import * as Auth from "./auth.ts";
import { AgentFileUrlRequest, isUnderRoot } from "./contract/files.ts";
import { ApiError } from "./http.ts";
import { call, notFound, ownedAgent, paddockFor, userPaddock } from "./paddock.ts";
import * as SignedUrls from "./signedUrls.ts";

const PURPOSE = "agent-file";
const FILES_PATH = "/paddock/files";

const FileGrant = Schema.Struct({ u: Schema.String, a: Schema.String, r: Schema.String });
const decodeGrant = Schema.decodeUnknownOption(FileGrant);

const invalid = (message: string) =>
  new ApiError({ status: 400, code: "invalid_request", message });

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

/** The token and the sandbox path of `/paddock/files/<token>/<path>`, or undefined. */
const fileRequest = (url: string) => {
  const pathname = url.split("?", 1)[0] ?? "";
  if (!pathname.startsWith(`${FILES_PATH}/`)) return undefined;
  const [token, ...encoded] = pathname.slice(FILES_PATH.length + 1).split("/");
  if (!token || encoded.length === 0) return undefined;
  const segments: Array<string> = [];
  for (const part of encoded) {
    let segment: string;
    try {
      segment = decodeURIComponent(part);
    } catch {
      return undefined;
    }
    if (segment === "" || segment === "." || segment === ".." || /[/\0]/.test(segment)) {
      return undefined;
    }
    segments.push(segment);
  }
  return { token, path: `/${segments.join("/")}` };
};

const textual = (type: string) =>
  type.startsWith("text/") || type === "application/javascript" || type === "application/json";

const contentTypeOf = (path: string) =>
  Option.match(Mime.getType(path), {
    onNone: () => "application/octet-stream",
    onSome: (type) => (textual(type) ? `${type}; charset=utf-8` : type),
  });

const routes = Effect.gen(function* () {
  const signer = yield* SignedUrls.make;

  /**
   * `POST /paddock/agents/:agentId/files/url`: a signed URL of a file of one of the user's agents,
   * ending in the file's path. The URL also reads the other files under `root`.
   */
  const mintUrl = Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const agentId = params.agentId;
    if (!agentId) return yield* notFound;
    const { path, root = parentOf(path) } = yield* HttpServerRequest.schemaBodyJson(
      AgentFileUrlRequest,
      { onExcessProperty: "error" },
    ).pipe(Effect.mapError(() => invalid("The body must be {path, root?}: absolute paths")));
    if (path === "/" || !isUnderRoot(root, path)) {
      return yield* invalid("path must be a file under root");
    }
    const user = yield* userPaddock;
    yield* ownedAgent(user, agentId);
    const signed = yield* signer.sign(
      PURPOSE,
      { u: user.userId, a: agentId, r: root },
      (token) => `${FILES_PATH}/${token}${encodePath(path)}`,
    );
    return HttpServerResponse.jsonUnsafe(signed, { headers: { "cache-control": "no-store" } });
  });

  /**
   * `GET /paddock/files/<token>/<path>`: the file, read from the agent's sandbox as the user who
   * signed the URL, while that user still owns the agent. A `Range` request reads that range.
   */
  const readFile = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const target = fileRequest(request.url);
    if (target === undefined) return yield* invalid("The URL does not name a file");
    const grant = yield* signer.open(PURPOSE, decodeGrant, target.token);
    if (!isUnderRoot(grant.r, target.path)) return yield* SignedUrls.expired;
    const user = yield* paddockFor(grant.u, null);
    yield* ownedAgent(user, grant.a);
    const files = user.paddock.agent(grant.a).files;
    const headers = {
      ...SignedUrls.signedHeaders,
      "accept-ranges": "bytes",
      "cache-control": "private, no-cache",
    };
    const contentType = contentTypeOf(target.path);
    const range = SignedUrls.requestedRange(request.headers.range);
    if (range === undefined) {
      const body = yield* call((signal) => files.readStream(target.path, {}, { signal }));
      return HttpServerResponse.stream(
        Stream.fromReadableStream({ evaluate: () => body, onError: (error) => error }),
        { headers, contentType },
      );
    }
    const content = yield* call((signal) =>
      files.read(target.path, { range }, { signal }).catch((error: unknown) => {
        if (PaddockError.is(error) && error.status === 416) return null;
        throw error;
      }),
    );
    if (content === null) {
      return HttpServerResponse.empty({ status: 416, headers });
    }
    if (content.range === null) {
      return HttpServerResponse.uint8Array(content.data, { headers, contentType });
    }
    return HttpServerResponse.uint8Array(content.data, {
      status: 206,
      headers: {
        ...headers,
        "content-range": `bytes ${content.range.start}-${content.range.end}/${content.size}`,
      },
      contentType,
    });
  });

  return Layer.mergeAll(
    HttpRouter.add("POST", "/paddock/agents/:agentId/files/url", mintUrl).pipe(
      Layer.provide(Auth.layerMiddleware),
    ),
    HttpRouter.add("GET", `${FILES_PATH}/*`, readFile, { redactedParams: ["*"] }),
  );
});

/** Signed URLs of agent files, for pages, images and media an element loads by itself. */
export const layer = Layer.unwrap(routes);
