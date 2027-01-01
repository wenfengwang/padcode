import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createLastMessageVisibility, LAST_MESSAGE_CLEARANCE } from "./lastMessageVisibility";
import type { GroupedThreadFeedRow } from "./pending-thread-feed";

const VIEWPORT = 800;
const COMPOSER_INSET = 150;
const KEYBOARD = 300;
const DIVIDER = 80;

type Row = { readonly id: string; readonly height: number; readonly role?: "user" | "assistant" };

const HISTORY: ReadonlyArray<Row> = Array.from({ length: 20 }, (_, index) => ({
  id: `answer-${index}`,
  height: 100,
  role: "assistant",
}));
const STEERS: ReadonlyArray<Row> = [
  { id: "steer-1", height: 90, role: "user" },
  { id: "steer-2", height: 90, role: "user" },
];
const divider: Row = { id: "compaction", height: DIVIDER };

let frames: Map<number, () => void>;

beforeEach(() => {
  frames = new Map();
  let nextFrame = 0;
  vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
    nextFrame += 1;
    frames.set(nextFrame, callback);
    return nextFrame;
  });
  vi.stubGlobal("cancelAnimationFrame", (frame: number) => frames.delete(frame));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function runFrames() {
  while (frames.size > 0) {
    const due = [...frames.values()];
    frames.clear();
    for (const callback of due) callback();
  }
}

/** A list that, like LegendList, follows the end only from the end and otherwise holds the rows at the top. */
function openFeed(options: { readonly fromEnd: number; readonly footerHeight?: number }) {
  const footerHeight = options.footerHeight ?? 0;
  const visibility = createLastMessageVisibility();
  let rows: ReadonlyArray<Row> = [...HISTORY, ...STEERS];
  let feed: ReadonlyArray<unknown> = [];
  let inset = COMPOSER_INSET;
  let scroll = 0;
  const top = (index: number) => rows.slice(0, index).reduce((sum, row) => sum + row.height, 0);
  const end = () => top(rows.length) + footerHeight + inset - VIEWPORT;
  scroll = end() - options.fromEnd;
  const scrollToOffset = vi.fn((params: { offset: number }) => {
    scroll = Math.min(params.offset, end());
  });
  const list = {
    getState: () => ({
      distanceFromEnd: end() - scroll,
      isAtEnd: end() - scroll <= 1,
      isFollowingEnd: end() - scroll <= 1,
      positionAtIndex: top,
      scroll,
    }),
    scrollToOffset,
  };
  const publish = () =>
    visibility.update({
      list: list as never,
      feed,
      rows: rows.map(({ id, role }) =>
        role ? { id, type: "message", message: { role } } : { id, type: "activity-group" },
      ) as unknown as ReadonlyArray<GroupedThreadFeedRow>,
      footerHeight,
      positioning: false,
    });
  const change = (next: ReadonlyArray<Row>) => {
    const following = list.getState().isFollowingEnd;
    const held = rows.findIndex((_, index) => top(index + 1) > scroll);
    const heldId = rows[held]!.id;
    const heldOffset = scroll - top(held);
    rows = next;
    scroll = following ? end() : top(rows.findIndex((row) => row.id === heldId)) + heldOffset;
    publish();
  };
  publish();
  runFrames();
  return {
    scrollToOffset,
    visibility,
    rows: () => rows,
    scroll: () => scroll,
    /** How far the last row's bottom sits below where it rests at the end of the feed. */
    lastRowBelowRest: () => end() - scroll - footerHeight,
    update: (next: ReadonlyArray<Row>) => {
      feed = [...next];
      change(next);
    },
    toggle: change,
    scrollBy: (distance: number) => {
      scroll += distance;
      visibility.scrolled();
    },
    setKeyboard: (open: boolean, lifts: boolean) => {
      inset = COMPOSER_INSET + (open ? KEYBOARD : 0);
      if (!lifts) return;
      scroll += open ? KEYBOARD : -KEYBOARD;
      visibility.scrolled();
    },
  };
}

const withDivider = [...HISTORY, divider, ...STEERS];

describe("a divider inserted above the last message", () => {
  it("leaves end following to the list when the feed is at the end", () => {
    const feed = openFeed({ fromEnd: 0 });
    feed.update(withDivider);
    runFrames();
    expect(feed.scrollToOffset).not.toHaveBeenCalled();
    expect(feed.lastRowBelowRest()).toBe(0);
  });

  it("scrolls by the covered part when the last status was visible slightly off the end", () => {
    const feed = openFeed({ fromEnd: 10 });
    const before = feed.scroll();
    feed.update(withDivider);
    expect(feed.lastRowBelowRest()).toBe(10 + DIVIDER);
    runFrames();
    expect(feed.lastRowBelowRest()).toBe(LAST_MESSAGE_CLEARANCE);
    expect(feed.scroll() - before).toBe(10 + DIVIDER - LAST_MESSAGE_CLEARANCE);
  });

  it("keeps the status in view through a second insertion and one accepted steer", () => {
    const feed = openFeed({ fromEnd: 10 });
    feed.update(withDivider);
    runFrames();
    feed.update([...HISTORY, divider, STEERS[0]!, { id: "tool", height: 40 }, STEERS[1]!]);
    runFrames();
    expect(feed.lastRowBelowRest()).toBe(LAST_MESSAGE_CLEARANCE);
  });

  it("waits for the divider's measured height", () => {
    const feed = openFeed({ fromEnd: 10 });
    feed.update([...HISTORY, { ...divider, height: 180 }, ...STEERS]);
    feed.update(withDivider);
    feed.visibility.contentResized();
    runFrames();
    expect(feed.lastRowBelowRest()).toBe(LAST_MESSAGE_CLEARANCE);
  });

  it.each([40, 400, 1500])("never moves a reader %i points up in older messages", (fromEnd) => {
    const feed = openFeed({ fromEnd });
    const before = feed.scroll();
    feed.update(withDivider);
    runFrames();
    expect(feed.scrollToOffset).not.toHaveBeenCalled();
    expect(feed.scroll()).toBe(before);
  });

  it("does not move a reader who scrolled up after the status was visible", () => {
    const feed = openFeed({ fromEnd: 10 });
    feed.scrollBy(-300);
    feed.update(withDivider);
    runFrames();
    expect(feed.scrollToOffset).not.toHaveBeenCalled();
  });

  it("does not scroll under a finger", () => {
    const feed = openFeed({ fromEnd: 10 });
    feed.visibility.setUserScrolling(true);
    feed.update(withDivider);
    runFrames();
    expect(feed.scrollToOffset).not.toHaveBeenCalled();
  });

  it("counts a footer under the last message as visible space", () => {
    const feed = openFeed({ fromEnd: 45, footerHeight: 40 });
    feed.update(withDivider);
    runFrames();
    expect(feed.lastRowBelowRest()).toBe(LAST_MESSAGE_CLEARANCE);
  });

  it("keeps the status above an open keyboard that lifted the feed, and after it closes", () => {
    const feed = openFeed({ fromEnd: 10 });
    feed.setKeyboard(true, true);
    feed.update(withDivider);
    runFrames();
    expect(feed.lastRowBelowRest()).toBe(LAST_MESSAGE_CLEARANCE);
    feed.setKeyboard(false, true);
    feed.update([...withDivider.slice(0, -1), { id: "tool", height: 40 }, withDivider.at(-1)!]);
    runFrames();
    expect(feed.lastRowBelowRest()).toBe(LAST_MESSAGE_CLEARANCE);
  });

  it("does not scroll when an open keyboard already covered the status", () => {
    const feed = openFeed({ fromEnd: 10 });
    feed.setKeyboard(true, false);
    feed.update(withDivider);
    runFrames();
    expect(feed.scrollToOffset).not.toHaveBeenCalled();
  });
});

it("leaves the feed alone when the reader expands a row or the last message itself grows", () => {
  const feed = openFeed({ fromEnd: 10 });
  feed.toggle([...HISTORY, { id: "detail", height: 200 }, ...STEERS]);
  runFrames();
  expect(feed.scrollToOffset).not.toHaveBeenCalled();

  const growing = openFeed({ fromEnd: 10 });
  growing.update([...HISTORY, STEERS[0]!, { ...STEERS[1]!, height: 300 }]);
  runFrames();
  expect(growing.scrollToOffset).not.toHaveBeenCalled();
});

it("keeps the place of a reader when a new message arrives below", () => {
  const feed = openFeed({ fromEnd: 10 });
  feed.update([...feed.rows(), { id: "steer-3", height: 90, role: "user" }]);
  runFrames();
  expect(feed.scrollToOffset).not.toHaveBeenCalled();
});
