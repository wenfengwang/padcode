import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";

import * as Auth from "../auth.ts";
import {
  SEARCH_LIMIT_MAX,
  SEARCH_QUERY_MAX_LENGTH,
  type SearchHit,
  type SearchHitKind,
  type SearchResult,
  type SearchSession,
} from "../contract/search.ts";
import { ApiError } from "../http.ts";
import { userPaddock } from "../paddock.ts";
import { listServers } from "../servers.ts";

const DEFAULT_LIMIT = 20;
const MAX_WORDS = 8;
const MIN_INDEXED_WORD = 3;
const MAX_OFFSET = 1000;
const HITS_PER_SESSION = 3;
const SNIPPET_LENGTH = 240;
const SNIPPET_LEAD = 60;

const noStore = { "cache-control": "no-store" };

const escapeRegExp = (text: string) => text.replace(/[\\^$.*+?()[\]{}|/]/g, "\\$&");
const escapeLike = (text: string) => text.replace(/[\\%_]/g, "\\$&");

export const queryWords = (query: string): ReadonlyArray<string> => {
  const seen = new Set<string>();
  const words: Array<string> = [];
  for (const word of query.slice(0, SEARCH_QUERY_MAX_LENGTH).trim().split(/\s+/u)) {
    const key = word.toLowerCase();
    if (word === "" || seen.has(key)) continue;
    seen.add(key);
    words.push(word);
    if (words.length === MAX_WORDS) break;
  }
  return words;
};

const isLowSurrogate = (code: number) => code >= 0xdc00 && code <= 0xdfff;

export const snippetOf = (
  body: string,
  words: ReadonlyArray<string>,
): { readonly snippet: string; readonly ranges: ReadonlyArray<readonly [number, number]> } => {
  const flat = body.replace(/\s+/gu, " ").trim();
  const source = [...words]
    .sort((a, b) => b.length - a.length)
    .map(escapeRegExp)
    .join("|");
  const first = Math.max(0, flat.search(new RegExp(source, "iu")));
  const room = SNIPPET_LENGTH - 2;
  let start = Math.max(0, Math.min(first - SNIPPET_LEAD, flat.length - room));
  let end = Math.min(flat.length, start + room);
  if (isLowSurrogate(flat.charCodeAt(start))) start += 1;
  if (isLowSurrogate(flat.charCodeAt(end))) end -= 1;
  const snippet = `${start > 0 ? "…" : ""}${flat.slice(start, end)}${end < flat.length ? "…" : ""}`;
  const ranges = [...snippet.matchAll(new RegExp(source, "giu"))].map(
    (match) => [match.index, match.index + match[0].length] as const,
  );
  return { snippet, ranges };
};

const decodeCursor = (cursor: string | null) => {
  if (cursor === null) return 0;
  const offset = /^\d{1,4}$/.test(cursor) ? Number(cursor) : Number.NaN;
  return offset <= MAX_OFFSET ? offset : undefined;
};

const badRequest = (code: string, message: string) => new ApiError({ status: 400, code, message });

interface Row {
  readonly agent_id: string;
  readonly session_id: string;
  readonly score: number;
  readonly hit_count: number;
  readonly latest_at: string;
  readonly title: string | null;
  readonly doc_id: string;
  readonly kind: SearchHitKind;
  readonly body: string;
  readonly quality: number;
  readonly at: string;
}

const iso = (column: string) =>
  `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

const layerSearch = HttpRouter.add(
  "GET",
  "/search",
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = new URL(request.url, "http://localhost").searchParams;
    const words = queryWords(params.get("q") ?? "");
    if (words.length === 0) return yield* badRequest("invalid_query", "q must hold a word");
    const limitParam = params.get("limit");
    const limit = limitParam === null ? DEFAULT_LIMIT : Number(limitParam);
    if (!Number.isInteger(limit) || limit < 1 || limit > SEARCH_LIMIT_MAX) {
      return yield* badRequest("invalid_limit", `limit must be 1 to ${SEARCH_LIMIT_MAX}`);
    }
    const offset = decodeCursor(params.get("cursor"));
    if (offset === undefined) return yield* badRequest("invalid_cursor", "Unknown cursor");
    if (!words.some((word) => [...word].length >= MIN_INDEXED_WORD)) {
      return HttpServerResponse.jsonUnsafe(
        { sessions: [], nextCursor: null } satisfies SearchResult,
        { headers: noStore },
      );
    }

    const user = yield* userPaddock;
    const { data } = yield* listServers(user);
    const agentIds = data.map(({ agent }) => agent.id);
    const matches = words.map((word) => sql`body ILIKE ${`%${escapeLike(word)}%`}`);
    const quality = words
      .map((word) => {
        const pattern = escapeRegExp(word);
        return sql`CASE WHEN body ~* ${`\\m${pattern}\\M`} THEN 1.0
          WHEN body ~* ${`\\m${pattern}`} THEN 0.8 ELSE 0.3 END`;
      })
      .reduce((sum, term) => sql`${sum} + ${term}`);
    const rows = yield* sql<Row>`
      WITH hits AS (
        SELECT agent_id, session_id, doc_id, kind, body, at,
          (${quality}) / ${words.length}::float8
            + CASE WHEN kind = 'title' THEN 0.25 ELSE 0 END AS quality
        FROM search_docs d
        WHERE user_id = ${user.userId} AND agent_id = ANY(${agentIds}::text[]) AND ${sql.and(matches)}
          AND NOT EXISTS (
            SELECT 1 FROM search_deleted_sessions x
            WHERE x.user_id = d.user_id AND x.session_id = d.session_id
          )
          AND NOT EXISTS (
            SELECT 1 FROM search_sessions a
            WHERE a.user_id = d.user_id AND a.session_id = d.session_id AND a.archived
          )
      ),
      sessions AS (
        SELECT agent_id, session_id, max(quality) AS score, max(at) AS latest_at,
          count(*)::int AS hit_count
        FROM hits GROUP BY agent_id, session_id
        ORDER BY score DESC, latest_at DESC, session_id
        LIMIT ${limit + 1} OFFSET ${offset}
      ),
      ranked AS (
        SELECT hits.*, row_number() OVER (
          PARTITION BY agent_id, session_id ORDER BY quality DESC, at DESC, doc_id
        ) AS rank
        FROM hits WHERE session_id IN (SELECT session_id FROM sessions)
      )
      SELECT s.agent_id, s.session_id, s.score, s.hit_count, ${sql.literal(iso("s.latest_at"))} AS latest_at,
        NULLIF(t.body, '') AS title, r.doc_id, r.kind, r.body, r.quality, ${sql.literal(iso("r.at"))} AS at
      FROM sessions s
      JOIN ranked r ON r.agent_id = s.agent_id AND r.session_id = s.session_id AND r.rank <= ${HITS_PER_SESSION}
      LEFT JOIN search_docs t
        ON t.user_id = ${user.userId} AND t.agent_id = s.agent_id AND t.session_id = s.session_id AND t.doc_id = 'title'
      ORDER BY s.score DESC, s.latest_at DESC, s.session_id, r.rank
    `;

    const sessions: Array<Omit<SearchSession, "hits"> & { readonly hits: Array<SearchHit> }> = [];
    for (const row of rows) {
      let session = sessions.at(-1);
      if (session?.sessionId !== row.session_id) {
        session = {
          agentId: row.agent_id,
          sessionId: row.session_id,
          title: row.title,
          score: Number(row.score),
          latestAt: row.latest_at,
          hitCount: row.hit_count,
          hits: [],
        };
        sessions.push(session);
      }
      session.hits.push({
        kind: row.kind,
        messageId: row.kind === "title" ? null : row.doc_id,
        quality: Number(row.quality),
        ...snippetOf(row.body, words),
        at: row.at,
      });
    }
    const more = sessions.length > limit && offset + limit < MAX_OFFSET;
    return HttpServerResponse.jsonUnsafe(
      {
        sessions: more ? sessions.slice(0, limit) : sessions,
        nextCursor: more ? String(offset + limit) : null,
      } satisfies SearchResult,
      { headers: noStore },
    );
  }),
);

export const layer = layerSearch.pipe(Layer.provide(Auth.layerMiddleware));
