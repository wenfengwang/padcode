import type { LegendListRef } from "@legendapp/list/react-native";

import type { GroupedThreadFeedRow } from "./pending-thread-feed";

type FeedList = {
  readonly getState: () => Pick<
    ReturnType<LegendListRef["getState"]>,
    "distanceFromEnd" | "isAtEnd" | "isFollowingEnd" | "positionAtIndex" | "scroll"
  >;
  readonly scrollToOffset: (params: { offset: number; animated: boolean }) => unknown;
};

interface FeedSnapshot {
  readonly list: FeedList;
  /** The thread's feed; expanding or collapsing rows changes `rows` but not this. */
  readonly feed: ReadonlyArray<unknown>;
  readonly rows: ReadonlyArray<GroupedThreadFeedRow>;
  readonly footerHeight: number;
  /** The feed is still landing or jumping to a message. */
  readonly positioning: boolean;
}

interface LastMessagePosition {
  readonly feed: FeedSnapshot["feed"];
  readonly rows: FeedSnapshot["rows"];
  /** The last row's top, measured from the top of the viewport. */
  readonly top: number;
}

/**
 * How far past its resting place a last message can sit with its status line still in view: the
 * row's own bottom margin, and the gap the feed's end inset leaves under the floating control.
 */
const LAST_MESSAGE_CLEARANCE = 16;

/**
 * Short of the end the list holds the rows at the top of the viewport, so a row inserted above the
 * last message pushes that message's status under the floating control. This scrolls the message back
 * to its resting place, and only if the status was in view before the insertion.
 */
export function createLastMessageVisibility() {
  let current: FeedSnapshot | null = null;
  let previous: LastMessagePosition | null = null;
  let frame: number | null = null;
  let userScrolling = false;

  const position = (): LastMessagePosition | null => {
    const last = current?.rows.at(-1);
    if (current === null || last?.type !== "message" || last.message.role !== "user") return null;
    const state = current.list.getState();
    const top = state.positionAtIndex(current.rows.length - 1);
    if (top === undefined) return null;
    return { feed: current.feed, rows: current.rows, top: top - state.scroll };
  };

  const settle = () => {
    const before = previous;
    const after = position();
    previous = after;
    if (before === null || after === null || current === null) return;
    if (current.positioning || userScrolling) return;
    if (before.feed === after.feed || !insertedAboveLastRow(before.rows, after.rows)) return;
    const { list, footerHeight } = current;
    const state = list.getState();
    if (state.isAtEnd || state.isFollowingEnd) return;
    const pushed = after.top - before.top;
    const belowRest = state.distanceFromEnd - footerHeight;
    const covered = belowRest - LAST_MESSAGE_CLEARANCE;
    if (covered <= 0 || covered > pushed) return;
    previous = { ...after, top: after.top - belowRest };
    void list.scrollToOffset({ offset: state.scroll + belowRest, animated: false });
  };

  // Rows measure and the list restores its own position in the frame after a change.
  const settleAfterLayout = () => {
    if (frame !== null) cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        frame = null;
        settle();
      });
    });
  };

  return {
    update: (next: FeedSnapshot) => {
      if (
        current !== null &&
        current.feed === next.feed &&
        insertedAboveLastRow(current.rows, next.rows)
      ) {
        previous = null;
      }
      current = next;
      settleAfterLayout();
    },
    contentResized: settleAfterLayout,
    scrolled: () => {
      if (frame === null || userScrolling) previous = position();
    },
    setUserScrolling: (scrolling: boolean) => {
      userScrolling = scrolling;
    },
    dispose: () => {
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
      previous = null;
    },
  };
}

function insertedAboveLastRow(before: FeedSnapshot["rows"], after: FeedSnapshot["rows"]) {
  if (before.at(-1)?.id !== after.at(-1)?.id) return false;
  const known = new Set(before.map((row) => row.id));
  return after.some((row) => !known.has(row.id));
}
