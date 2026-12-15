import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import * as Auth from "../auth.ts";
import { CurrentUser } from "../auth.ts";
import { GitHubMediaUrlRequest } from "../contract/github.ts";
import { ApiError } from "../http.ts";
import * as SignedUrls from "../signedUrls.ts";
import { githubConfig, readAccount } from "./accounts.ts";

/** The fetch GitHub media goes through; tests replace it. */
export const GitHubMediaFetch = Context.Reference<typeof globalThis.fetch>(
  "@t3tools/padcode-api/github/media/GitHubMediaFetch",
  { defaultValue: () => globalThis.fetch },
);

const PURPOSE = "github-media";
const MEDIA_PATH = "/github/media";
const MAX_REDIRECTS = 3;
const MEDIA_TYPE = /^(?:image|video|audio)\/[\w!#$&^.+-]+$/i;
const ATTACHMENT_PATH =
  /^\/(?:user-attachments\/assets\/[\w-]+|[^/]+\/[^/]+\/assets\/\d+\/[\w-]+)$/u;
const LEGACY_ATTACHMENT_REPOSITORY = /^\/([^/]+\/[^/]+)\/assets\//u;
const RAW_HOST = "raw.githubusercontent.com";
const LFS_HOST = "media.githubusercontent.com";
// GitHub's signed upload links last about five minutes.
const SIGNED_URL_TTL_MS = 4 * 60_000;
const SIGNED_URL_CACHE_MAX = 256;
const PASSED_HEADERS = ["content-range", "accept-ranges", "etag", "last-modified"] as const;

const MediaGrant = Schema.Struct({
  u: Schema.String,
  url: Schema.String,
  r: Schema.optionalKey(Schema.String),
});
const decodeGrant = Schema.decodeUnknownOption(MediaGrant);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const invalid = (message: string) =>
  new ApiError({ status: 400, code: "invalid_request", message });

const unavailable = new ApiError({
  status: 404,
  code: "media_unavailable",
  message: "GitHub did not hand out this media",
});

const plainHttps = (url: URL) =>
  url.protocol === "https:" && url.port === "" && url.username === "" && url.password === "";

/** A GitHub upload, or a file of a repository on the raw or LFS host: what a token decides. */
const isGitHubMedia = (raw: string) => {
  const url = URL.parse(raw);
  if (url === null || !plainHttps(url)) return false;
  const host = url.hostname.toLowerCase();
  if (host === RAW_HOST || host === LFS_HOST) return url.pathname.length > 1;
  return host === "github.com" && ATTACHMENT_PATH.test(url.pathname);
};

/** The token only goes to GitHub's own hosts, never to the object stores a redirect leads to. */
const isCredentialedHost = (url: URL) =>
  plainHttps(url) && ["github.com", RAW_HOST, LFS_HOST].includes(url.hostname.toLowerCase());

const contentTypeOf = (response: Response) =>
  response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() ?? "";

const isMedia = (response: Response | null): response is Response =>
  response !== null &&
  (response.status === 200 || response.status === 206) &&
  MEDIA_TYPE.test(contentTypeOf(response));

const routes = Effect.gen(function* () {
  const signer = yield* SignedUrls.make;
  const fetchMedia = yield* GitHubMediaFetch;
  const signedUrls = new Map<string, { readonly at: number; readonly url: string }>();

  const request = (url: string, init: RequestInit) =>
    Effect.tryPromise({
      try: (signal) => fetchMedia(url, { ...init, signal }),
      catch: () =>
        new ApiError({ status: 502, code: "github_unavailable", message: "GitHub did not answer" }),
    });

  const follow = Effect.fn("GitHubMedia.follow")(function* (
    url: string,
    range: string | undefined,
    token: string | undefined,
  ) {
    let target = new URL(url);
    for (let hop = 0; ; hop += 1) {
      const response = yield* request(target.toString(), {
        redirect: "manual",
        headers: {
          "user-agent": "padcode",
          "accept-encoding": "identity",
          ...(range === undefined ? {} : { range }),
          ...(token !== undefined && isCredentialedHost(target)
            ? { authorization: `Bearer ${token}` }
            : {}),
        },
      });
      if (response.status < 300 || response.status >= 400) return response;
      void response.body?.cancel();
      const location = response.headers.get("location");
      const next = location === null ? null : URL.parse(location, target);
      if (next === null || !plainHttps(next) || hop >= MAX_REDIRECTS) return null;
      target = next;
    }
  });

  // An organization with SAML SSO answers a token request for an upload with its sign-in page;
  // rendering the link as markdown in the repository hands back a signed URL.
  const renderSignedUrl = Effect.fn("GitHubMedia.renderSignedUrl")(function* (
    apiUrl: string,
    url: string,
    repository: string,
    token: string,
  ) {
    const response = yield* request(`${apiUrl}/markdown`, {
      method: "POST",
      redirect: "error",
      headers: {
        "user-agent": "padcode",
        accept: "text/html",
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: encodeJson({ text: `![](${url})`, mode: "gfm", context: repository }),
    }).pipe(Effect.orElseSucceed(() => null));
    if (response?.status !== 200) return null;
    const html = yield* Effect.promise(() => response.text().catch(() => ""));
    for (const match of html.matchAll(/<img\b[^>]*\ssrc\s*=\s*(["'])(.*?)\1/giu)) {
      const signed = URL.parse(match[2]?.replaceAll("&amp;", "&") ?? "");
      if (
        signed !== null &&
        plainHttps(signed) &&
        signed.hostname === "private-user-images.githubusercontent.com" &&
        signed.searchParams.get("jwt")
      ) {
        return signed.toString();
      }
    }
    return null;
  });

  const fetchGrant = Effect.fn("GitHubMedia.fetch")(function* (
    grant: typeof MediaGrant.Type,
    range: string | undefined,
  ) {
    const github = yield* githubConfig;
    const account = github === undefined ? undefined : yield* readAccount(github, grant.u);
    const token = account?.token === undefined ? undefined : Redacted.value(account.token);
    const target = new URL(grant.url);
    const repository = LEGACY_ATTACHMENT_REPOSITORY.exec(target.pathname)?.[1] ?? grant.r;
    const cacheKey = [grant.u, repository ?? "", grant.url].map(encodeURIComponent).join("|");
    const now = yield* Clock.currentTimeMillis;
    const cached = signedUrls.get(cacheKey);
    if (cached !== undefined && now - cached.at < SIGNED_URL_TTL_MS) {
      const media = yield* follow(cached.url, range, undefined);
      if (media?.status !== 403) return media;
    }
    signedUrls.delete(cacheKey);
    const response = yield* follow(grant.url, range, token);
    if (
      target.hostname === RAW_HOST &&
      response !== null &&
      contentTypeOf(response) === "text/plain"
    ) {
      const lfs = yield* follow(`https://${LFS_HOST}/media${target.pathname}`, range, token);
      if (isMedia(lfs)) {
        void response.body?.cancel();
        return lfs;
      }
    }
    if (
      response === null ||
      contentTypeOf(response) !== "text/html" ||
      github === undefined ||
      token === undefined ||
      repository === undefined ||
      target.hostname !== "github.com"
    ) {
      return response;
    }
    void response.body?.cancel();
    const signed = yield* renderSignedUrl(github.apiUrl, grant.url, repository, token);
    if (signed === null) return null;
    const media = yield* follow(signed, range, undefined);
    if (isMedia(media)) {
      if (signedUrls.size >= SIGNED_URL_CACHE_MAX) {
        const oldest = signedUrls.keys().next().value;
        if (oldest !== undefined) signedUrls.delete(oldest);
      }
      signedUrls.set(cacheKey, { at: now, url: signed });
    }
    return media;
  });

  /** `POST /github/media/url`: a signed URL that fetches GitHub media as the user. */
  const mintUrl = Effect.gen(function* () {
    const input = yield* HttpServerRequest.schemaBodyJson(GitHubMediaUrlRequest, {
      onExcessProperty: "error",
    }).pipe(Effect.mapError(() => invalid("The body must be {url, repository?}")));
    if (!isGitHubMedia(input.url)) return yield* invalid("url is not media hosted on GitHub");
    const user = yield* CurrentUser;
    const signed = yield* signer.sign(
      PURPOSE,
      { u: user.userId, url: input.url, ...(input.repository ? { r: input.repository } : {}) },
      (token) => `${MEDIA_PATH}/${token}`,
    );
    return HttpServerResponse.jsonUnsafe(signed, { headers: { "cache-control": "no-store" } });
  });

  /** `GET /github/media/<token>`: the image, video or audio, a `Range` request passed through. */
  const readMedia = Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const grant = yield* signer.open(PURPOSE, decodeGrant, params["*"] ?? "");
    const request = yield* HttpServerRequest.HttpServerRequest;
    const media = yield* fetchGrant(grant, request.headers.range);
    if (media?.status === 416) {
      void media.body?.cancel();
      return HttpServerResponse.empty({ status: 416, headers: SignedUrls.signedHeaders });
    }
    if (!isMedia(media) || media.body === null) {
      void media?.body?.cancel();
      return yield* unavailable;
    }
    const body = media.body;
    const headers: Record<string, string> = {
      ...SignedUrls.signedHeaders,
      "cache-control": "private, max-age=300",
    };
    for (const name of PASSED_HEADERS) {
      const value = media.headers.get(name);
      if (value !== null) headers[name] = value;
    }
    const length = Number(media.headers.get("content-length") ?? Number.NaN);
    return HttpServerResponse.stream(
      Stream.fromReadableStream({ evaluate: () => body, onError: (error) => error }),
      {
        status: media.status,
        headers,
        contentType: contentTypeOf(media),
        ...(Number.isSafeInteger(length) && length >= 0 ? { contentLength: length } : {}),
      },
    );
  });

  return Layer.mergeAll(
    HttpRouter.add("POST", `${MEDIA_PATH}/url`, mintUrl).pipe(Layer.provide(Auth.layerMiddleware)),
    HttpRouter.add("GET", `${MEDIA_PATH}/*`, readMedia, { redactedParams: ["*"] }),
  );
});

/** GitHub media of pull requests and issues, fetched with the user's GitHub connection. */
export const layer = Layer.unwrap(routes);
