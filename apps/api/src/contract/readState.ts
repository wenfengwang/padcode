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
 * What one user has seen of one session and where they keep it in their own list; each member of
 * its server has their own. Unread: `markedUnread`, or `summary.lastActivityAt` later than
 * `lastVisitedAt` (ISO with microseconds, never moves back). List fields are absent when unset;
 * `settledAt` holds, and `unsettledAt` keeps auto-settle off, until a turn starts after it.
 */
export const ReadState = Schema.Struct({
  sessionId: SessionId,
  lastVisitedAt: Schema.NullOr(Schema.String),
  latestUserAuthoredMessageAt: Schema.optionalKey(Schema.String),
  markedUnread: Schema.Boolean,
  pinnedAt: Schema.optionalKey(Schema.String),
  pinOrder: Schema.optionalKey(Schema.String),
  activeOrder: Schema.optionalKey(Schema.String),
  settledAt: Schema.optionalKey(Schema.String),
  unsettledAt: Schema.optionalKey(Schema.String),
  snoozedUntil: Schema.optionalKey(Schema.String),
  autoSettleDisabledAt: Schema.optionalKey(Schema.String),
});
export type ReadState = typeof ReadState.Type;

// The keys `@t3tools/shared/pinOrderKey` makes: a trailing "a" leaves no room above the key.
const OrderKey = Schema.String.check(Schema.isPattern(/^0?[a-z]*[b-z]$/), Schema.isMaxLength(256));

/**
 * Body of `PUT /read-state/:sessionId`; an omitted field keeps its value. `lastVisitedAt` is the
 * later of the device clock and `summary.lastActivityAt`; it never moves back and is clamped to
 * 5 minutes ahead. `pinned`, `settled`, `unsettled` and `autoSettle: false` stamp the server's
 * time, `false` (`true` for `autoSettle`) clears it; null clears the order keys and the snooze.
 */
export const ReadStateUpdate = Schema.Struct({
  lastVisitedAt: Schema.optionalKey(Timestamp),
  markedUnread: Schema.optionalKey(Schema.Boolean),
  pinned: Schema.optionalKey(Schema.Boolean),
  pinOrder: Schema.optionalKey(Schema.NullOr(OrderKey)),
  activeOrder: Schema.optionalKey(Schema.NullOr(OrderKey)),
  settled: Schema.optionalKey(Schema.Boolean),
  unsettled: Schema.optionalKey(Schema.Literal(true)),
  snoozedUntil: Schema.optionalKey(Schema.NullOr(Timestamp)),
  autoSettle: Schema.optionalKey(Schema.Boolean),
});
export type ReadStateUpdate = typeof ReadStateUpdate.Type;
