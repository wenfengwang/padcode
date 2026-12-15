import { describe, expect, it } from "vite-plus/test";

import { RECENT_PADDOCK_SESSIONS, withRecentThread } from "./paddockRecentSessions.ts";

describe("withRecentThread", () => {
  it("puts the opened thread's session first and keeps each session once", () => {
    expect(withRecentThread(["b", "a"], "a")).toEqual(["a", "b"]);
    expect(withRecentThread(["b", "a"], "a~thr_1")).toEqual(["a", "b"]);
    expect(withRecentThread([], "a")).toEqual(["a"]);
  });

  it("drops the least recently opened beyond the limit", () => {
    const five = ["e", "d", "c", "b", "a"];
    expect(five).toHaveLength(RECENT_PADDOCK_SESSIONS);
    expect(withRecentThread(five, "f")).toEqual(["f", "e", "d", "c", "b"]);
    expect(withRecentThread(five, "c", 1)).toEqual(["c"]);
  });
});
