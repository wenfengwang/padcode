import { type FileRange, PaddockError } from "@paddockai/server";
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
const HEAD_BYTES = 64 * 1024;
const FILES_PATH = "/paddock/files";

const FileGrant = Schema.Struct({ u: Schema.String, a: Schema.String, r: Schema.String });
const decodeGrant = Schema.decodeUnknownOption(FileGrant);

const invalid = (message: string) =>
  new ApiError({ status: 400, code: "invalid_request", message });

const forbidden = new ApiError({
  status: 403,
  code: "forbidden",
  message: "This URL does not read dot-named files",
});

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

const parentOf = (path: string) => path.slice(0, path.lastIndexOf("/")) || "/";

const isPage = (path: string) => Option.getOrUndefined(Mime.getType(path)) === "text/html";

/** What a URL of `path` reads: an HTML page's folder (never the whole sandbox), else the file. */
const scopeOf = (path: string) => (isPage(path) && parentOf(path) !== "/" ? parentOf(path) : path);

/** A dot-named file or folder below a page's folder: `.env`, `.git/config`. */
const hiddenBelow = (root: string, path: string) =>
  path !== root &&
  path
    .slice(root.length + 1)
    .split("/")
    .some((segment) => segment.startsWith("."));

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

const streamOf = (body: ReadableStream<Uint8Array>) =>
  Stream.fromReadableStream({ evaluate: () => body, onError: (error) => error });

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
   * ending in the file's path.
   */
  const mintUrl = Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const agentId = params.agentId;
    if (!agentId) return yield* notFound;
    const { path } = yield* HttpServerRequest.schemaBodyJson(AgentFileUrlRequest, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError(() => invalid("The body must be {path}: an absolute path")));
    if (path === "/") return yield* invalid("path must be a file");
    const user = yield* userPaddock;
    yield* ownedAgent(user, agentId);
    const signed = yield* signer.sign(
      PURPOSE,
      { u: user.userId, a: agentId, r: scopeOf(path) },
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
    if (hiddenBelow(grant.r, target.path)) return yield* forbidden;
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
      return HttpServerResponse.stream(streamOf(body), { headers, contentType });
    }
    const readRange = (part: FileRange) =>
      call((signal) =>
        files.read(target.path, { range: part }, { signal }).catch((error: unknown) => {
          if (PaddockError.is(error) && error.status === 416) return null;
          throw error;
        }),
      );
    // A first read of at most HEAD_BYTES learns the size; the rest of the range is streamed.
    const head = yield* readRange(
      "suffix" in range
        ? { suffix: Math.min(range.suffix, HEAD_BYTES) }
        : {
            start: range.start,
            end: Math.min(range.end ?? Infinity, range.start + HEAD_BYTES - 1),
          },
    );
    if (head === null) {
      const last = yield* readRange({ suffix: 1 });
      return HttpServerResponse.empty({
        status: 416,
        headers: { ...headers, "content-range": `bytes */${last?.size ?? 0}` },
      });
    }
    if (head.range === null) {
      return HttpServerResponse.uint8Array(head.data, { headers, contentType });
    }
    const size = head.size;
    const start = "suffix" in range ? Math.max(0, size - range.suffix) : head.range.start;
    const end = "suffix" in range ? size - 1 : Math.min(range.end ?? size - 1, size - 1);
    const rest = (part: { readonly start: number; readonly end: number }) =>
      part.end < part.start
        ? Effect.succeed(Stream.empty)
        : call((signal) => files.readStream(target.path, { range: part }, { signal })).pipe(
            Effect.map(streamOf),
          );
    const body =
      "suffix" in range
        ? Stream.concat(
            yield* rest({ start, end: head.range.start - 1 }),
            Stream.succeed(head.data),
          )
        : Stream.concat(Stream.succeed(head.data), yield* rest({ start: head.range.end + 1, end }));
    return HttpServerResponse.stream(body, {
      status: 206,
      headers: { ...headers, "content-range": `bytes ${start}-${end}/${size}` },
      contentType,
      contentLength: end - start + 1,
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
