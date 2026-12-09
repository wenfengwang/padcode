import * as Schema from "effect/Schema";

/** A Paddock session id as Padcode stores it. */
export const SessionId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]+$/),
  Schema.isMaxLength(128),
);

const Timestamp = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})$/),
);

/**
 * What one user has seen of one session. A session is unread when `markedUnread` is set or its
 * `summary.lastActivityAt` is later than `lastVisitedAt`; clients compute that themselves.
 * `lastVisitedAt` is an ISO 8601 UTC timestamp and never moves backwards.
 */
export const ReadState = Schema.Struct({
  sessionId: SessionId,
  lastVisitedAt: Schema.NullOr(Schema.String),
  markedUnread: Schema.Boolean,
});
export type ReadState = typeof ReadState.Type;

/**
 * Body of `PUT /read-state/:sessionId`. A visit sends `{lastVisitedAt: <now>, markedUnread: false}`,
 * "mark unread" sends `{markedUnread: true}`. An omitted field keeps its stored value; an older
 * `lastVisitedAt` than the stored one is ignored.
 */
export const ReadStateUpdate = Schema.Struct({
  lastVisitedAt: Schema.optionalKey(Timestamp),
  markedUnread: Schema.optionalKey(Schema.Boolean),
});
export type ReadStateUpdate = typeof ReadStateUpdate.Type;
