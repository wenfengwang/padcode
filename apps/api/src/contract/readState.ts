import * as Schema from "effect/Schema";

/** A Paddock session id as Padcode stores it. */
export const SessionId = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_-]+$/),
  Schema.isMaxLength(128),
);

const TIMESTAMP =
  /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,6})?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;

const isTimestamp = (value: string) => {
  const match = TIMESTAMP.exec(value);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
};

const Timestamp = Schema.String.check(Schema.makeFilter(isTimestamp));

/**
 * What one user has seen of one session. A session is unread when `markedUnread` is set or its
 * `summary.lastActivityAt` is later than `lastVisitedAt`; clients compute that themselves.
 * `lastVisitedAt` is an ISO 8601 UTC timestamp with microseconds and never moves backwards.
 */
export const ReadState = Schema.Struct({
  sessionId: SessionId,
  lastVisitedAt: Schema.NullOr(Schema.String),
  latestUserAuthoredMessageAt: Schema.optionalKey(Schema.String),
  markedUnread: Schema.Boolean,
});
export type ReadState = typeof ReadState.Type;

/**
 * Body of `PUT /read-state/:sessionId`. A visit sends `{lastVisitedAt: <now>, markedUnread: false}`,
 * "mark unread" sends `{markedUnread: true}`. An omitted field keeps its stored value; an older
 * `lastVisitedAt` than the stored one is ignored. Send the later of the device clock and the
 * session's `summary.lastActivityAt`; values more than 5 minutes ahead of the server are clamped.
 */
export const ReadStateUpdate = Schema.Struct({
  lastVisitedAt: Schema.optionalKey(Timestamp),
  markedUnread: Schema.optionalKey(Schema.Boolean),
});
export type ReadStateUpdate = typeof ReadStateUpdate.Type;
