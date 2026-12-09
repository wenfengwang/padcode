import * as Schema from "effect/Schema";

export const SEARCH_QUERY_MAX_LENGTH = 200;
export const SEARCH_LIMIT_MAX = 50;

export const SearchHitKind = Schema.Literals(["title", "user", "assistant"]);
export type SearchHitKind = typeof SearchHitKind.Type;

/**
 * One matching text of a session: its title, or one user or assistant message of its main thread.
 * `snippet` is at most 240 characters of the text around the first match; `ranges` are the
 * `[start, end)` UTF-16 offsets of every query word found in `snippet`. `messageId` is the Paddock
 * message id, null for the title. `at` is when the message was written or the title set.
 */
export const SearchHit = Schema.Struct({
  kind: SearchHitKind,
  messageId: Schema.NullOr(Schema.String),
  snippet: Schema.String,
  ranges: Schema.Array(Schema.Tuple([Schema.Int, Schema.Int])),
  at: Schema.String,
});
export type SearchHit = typeof SearchHit.Type;

/**
 * One session with matches. `score` is its best hit's quality: per query word 1 for a whole word,
 * 0.8 for a word start, 0.3 inside a word, averaged, plus 0.25 for a title hit. `hitCount` counts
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
 * `GET /search?q=&limit=&cursor=`: the current user's sessions whose title or messages hold every
 * word of `q`, by `score` then `latestAt`, newest first. `nextCursor` is opaque; pass it back with
 * the same `q` for the next page; null on the last page.
 */
export const SearchResult = Schema.Struct({
  sessions: Schema.Array(SearchSession),
  nextCursor: Schema.NullOr(Schema.String),
});
export type SearchResult = typeof SearchResult.Type;
