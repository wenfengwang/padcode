import * as Schema from "effect/Schema";

export const SEARCH_QUERY_MAX_LENGTH = 200;
export const SEARCH_LIMIT_MAX = 50;

export const SearchHitKind = Schema.Literals(["title", "user", "assistant"]);
export type SearchHitKind = typeof SearchHitKind.Type;

/**
 * A matching title or main-thread user/assistant message (`messageId` null for the title), at `at`.
 * `snippet`: up to 240 chars around the first match; `ranges`: `[start, end)` UTF-16 offsets of the
 * query words in it. `quality`: per word 1 whole word, 0.8 word start, 0.3 inside; mean; +0.25 title.
 */
export const SearchHit = Schema.Struct({
  kind: SearchHitKind,
  messageId: Schema.NullOr(Schema.String),
  quality: Schema.Number,
  snippet: Schema.String,
  ranges: Schema.Array(Schema.Tuple([Schema.Int, Schema.Int])),
  at: Schema.String,
});
export type SearchHit = typeof SearchHit.Type;

/**
 * One session with matches. `score` is its best hit's `quality`. `hitCount` counts
 * every matching text; `hits` holds the best three, best first. `latestAt` is the newest hit's `at`.
 */
export const SearchSession = Schema.Struct({
  agentId: Schema.String,
  sessionId: Schema.String,
  title: Schema.NullOr(Schema.String),
  score: Schema.Number,
  latestAt: Schema.String,
  hitCount: Schema.Int,
  hits: Schema.Array(SearchHit),
});
export type SearchSession = typeof SearchSession.Type;

/**
 * `GET /search?q=&limit=&cursor=`: the current user's sessions with a title or message holding
 * every word of `q`, by `score` then `latestAt`, newest first. `nextCursor` is opaque; pass it back
 * with the same `q` for the next page (offsets: pages may shift as threads change); null at the end.
 */
export const SearchResult = Schema.Struct({
  sessions: Schema.Array(SearchSession),
  nextCursor: Schema.NullOr(Schema.String),
});
export type SearchResult = typeof SearchResult.Type;
