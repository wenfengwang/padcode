import type { ClientToken, Grant } from "@paddockai/server";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";

import * as Auth from "./auth.ts";
import { ApiConfig } from "./config.ts";
import {
  CreateShare,
  type GuestShare,
  GuestTokenRequest,
  type Share,
  SHARE_DEFAULT_EXPIRES_IN,
} from "./contract/shares.ts";
import { SessionId } from "./contract/readState.ts";
import { randomToken, sha256 } from "./crypto.ts";
import { ApiError } from "./http.ts";
import { call, ownedSessionAgent, paddockFor, userPaddock } from "./paddock.ts";

const GUEST_TOKEN_TTL_SECONDS = 15 * 60;
const PADDOCK_MIN_TOKEN_TTL_SECONDS = 60;
const RATE_WINDOW_MS = 60_000;
const MINTS_PER_SHARE_PER_WINDOW = 30;
const MINTS_PER_PEER_PER_WINDOW = 300;

const noStore = { "cache-control": "no-store" };
const json = (body: unknown) => HttpServerResponse.jsonUnsafe(body, { headers: noStore });

const isSessionId = Schema.is(SessionId);
const SHARE_ID = /^shr_[A-Za-z0-9_-]{43}$/;

const shareEnded = new ApiError({
  status: 404,
  code: "share_not_found",
  message: "This link has ended or is not valid",
});

const tooMany = new ApiError({
  status: 429,
  code: "rate_limited",
  message: "Too many requests for this link; try again in a minute",
});

const invalid = (message: string) =>
  new ApiError({ status: 400, code: "invalid_request", message });

interface ShareRow {
  readonly share_id: string;
  readonly user_id: string;
  readonly agent_id: string;
  readonly session_id: string;
  readonly allow_send: boolean;
  readonly created_at: string;
  readonly expires_at: string;
}

const iso = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') AS ${column}`;
const SHARE_COLUMNS = `share_id, user_id, agent_id, session_id, allow_send, ${iso("created_at")}, ${iso("expires_at")}`;

/** Counts requests per key in fixed one-minute windows. */
const makeRateLimit = () => {
  const windows = new Map<string, { start: number; count: number }>();
  return (key: string, limit: number) =>
    Effect.map(Clock.currentTimeMillis, (now) => {
      if (windows.size > 10_000) {
        for (const [k, w] of windows) if (now - w.start >= RATE_WINDOW_MS) windows.delete(k);
      }
      const current = windows.get(key);
      if (current === undefined || now - current.start >= RATE_WINDOW_MS) {
        windows.set(key, { start: now, count: 1 });
        return true;
      }
      current.count += 1;
      return current.count <= limit;
    });
};

const shareUrl = Effect.fn("shareUrl")(function* (shareId: string) {
  const config = yield* ApiConfig;
  return new URL(`/guest#${shareId}`, config.webUrl).toString();
});

const toShare = Effect.fn("toShare")(function* (row: ShareRow) {
  return {
    id: row.share_id,
    agentId: row.agent_id,
    sessionId: row.session_id,
    allowSend: row.allow_send,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    url: yield* shareUrl(row.share_id),
  } satisfies Share;
});

/** `POST /shares`: a new guest link on one of the signed-in user's sessions. */
const createShare = Effect.gen(function* () {
  const input = yield* HttpServerRequest.schemaBodyJson(CreateShare, {
    onExcessProperty: "error",
  }).pipe(
    Effect.mapError(() =>
      invalid("Expected {sessionId, allowSend?: boolean, expiresIn?: seconds (60 to 30 days)}"),
    ),
  );
  const user = yield* userPaddock;
  const agent = yield* ownedSessionAgent(user, input.sessionId);
  const sql = yield* SqlClient.SqlClient;
  const shareId = `shr_${randomToken(32)}`;
  const [row] = yield* sql<ShareRow>`
    INSERT INTO shares (share_id, user_id, agent_id, session_id, allow_send, expires_at)
    VALUES (${shareId}, ${user.userId}, ${agent.id}, ${input.sessionId}, ${input.allowSend ?? false},
      now() + make_interval(secs => ${input.expiresIn ?? SHARE_DEFAULT_EXPIRES_IN}))
    RETURNING ${sql.unsafe(SHARE_COLUMNS)}
  `;
  return json(yield* toShare(row!));
});

/** `GET /shares?sessionId=`: the session's links that still work, newest first. */
const listShares = Effect.gen(function* () {
  const user = yield* Auth.CurrentUser;
  const { sessionId } = yield* HttpServerRequest.ParsedSearchParams;
  if (typeof sessionId !== "string" || !isSessionId(sessionId)) {
    return yield* invalid("sessionId is required");
  }
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<ShareRow>`
    SELECT ${sql.unsafe(SHARE_COLUMNS)} FROM shares
    WHERE user_id = ${user.userId} AND session_id = ${sessionId}
      AND revoked_at IS NULL AND expires_at > now()
    ORDER BY created_at DESC, share_id
  `;
  return json({ data: yield* Effect.forEach(rows, toShare) });
});

/**
 * `DELETE /shares/:id`: ends a link. Padcode stops minting guest tokens for it at once; a token
 * already handed out keeps working until its own expiry (at most 15 minutes), since Paddock has
 * no way to revoke a client token.
 */
const revokeShare = Effect.gen(function* () {
  const user = yield* Auth.CurrentUser;
  const { id } = yield* HttpRouter.params;
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql`
    UPDATE shares SET revoked_at = COALESCE(revoked_at, now())
    WHERE share_id = ${id ?? ""} AND user_id = ${user.userId}
    RETURNING share_id
  `;
  if (rows.length === 0) {
    return yield* new ApiError({ status: 404, code: "not_found", message: "Not found" });
  }
  return HttpServerResponse.empty({ status: 204 });
});

const peerKey = (request: HttpServerRequest.HttpServerRequest) =>
  `peer:${Option.getOrElse(request.remoteAddress, () => "unknown")}`;

/**
 * `POST /shares/:id/token`, no sign-in: the guest page token callback. A Paddock token for the
 * shared session only, minted with the owner credential: read, plus `send` when allowed; the guest
 * as its own participant; 15 minutes, re-minted while the share lasts.
 */
const mintGuestToken = Effect.fn("mintGuestToken")(function* (
  take: ReturnType<typeof makeRateLimit>,
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const { id } = yield* HttpRouter.params;
  const shareId = id ?? "";
  if (!(yield* take(peerKey(request), MINTS_PER_PEER_PER_WINDOW))) return yield* tooMany;
  if (!SHARE_ID.test(shareId)) return yield* shareEnded;
  if (!(yield* take(`share:${shareId}`, MINTS_PER_SHARE_PER_WINDOW))) {
    return yield* tooMany;
  }
  const input = yield* HttpServerRequest.schemaBodyJson(GuestTokenRequest, {
    onExcessProperty: "error",
  }).pipe(Effect.mapError(() => invalid("Expected {name?: string}")));
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<ShareRow & { readonly seconds_left: number }>`
    SELECT ${sql.unsafe(SHARE_COLUMNS)},
      ceil(extract(epoch FROM expires_at - now()))::int AS seconds_left
    FROM shares
    WHERE share_id = ${shareId} AND revoked_at IS NULL AND expires_at > now()
  `;
  if (row === undefined) return yield* shareEnded;
  const owner = yield* paddockFor(row.user_id, null);
  const grants: Array<Grant> = row.allow_send ? ["send"] : [];
  const name = input.name?.trim();
  const token: ClientToken = yield* call((signal) =>
    owner.paddock.agent(row.agent_id).tokens.create(
      {
        sessionId: row.session_id,
        participant: {
          id: `guest_${sha256(shareId).toString("hex").slice(0, 24)}`,
          ...(name ? { name } : {}),
        },
        grants,
        ttlSeconds: Math.max(
          PADDOCK_MIN_TOKEN_TTL_SECONDS,
          Math.min(GUEST_TOKEN_TTL_SECONDS, row.seconds_left),
        ),
      },
      { signal },
    ),
  ).pipe(
    Effect.catchIf(
      (error) => error.status === 400 || error.status === 404,
      () => shareEnded,
    ),
  );
  const share: GuestShare = {
    paddockBaseUrl: owner.baseUrl,
    agentId: row.agent_id,
    sessionId: row.session_id,
    allowSend: row.allow_send,
    expiresAt: row.expires_at,
  };
  return json({ token, share });
});

export const layer = Layer.mergeAll(
  Layer.mergeAll(
    HttpRouter.add("POST", "/shares", createShare),
    HttpRouter.add("GET", "/shares", listShares),
    HttpRouter.add("DELETE", "/shares/:id", revokeShare),
  ).pipe(Layer.provide(Auth.layerMiddleware)),
  Layer.unwrap(
    Effect.sync(() => HttpRouter.add("POST", "/shares/:id/token", mintGuestToken(makeRateLimit()))),
  ),
);
