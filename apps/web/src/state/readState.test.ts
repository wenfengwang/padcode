import { describe, expect, it } from "vite-plus/test";

import { isSessionUnread, sessionVisitWatermark } from "./readState";

const visited = (lastVisitedAt: string | null, markedUnread = false) => ({
  sessionId: "ses_1",
  lastVisitedAt,
  markedUnread,
});

describe("isSessionUnread", () => {
  it("is unread after activity later than the last visit", () => {
    expect(isSessionUnread(visited("2026-12-09T10:00:00.000000Z"), "2026-12-09T10:00:01Z")).toBe(
      true,
    );
    expect(isSessionUnread(visited("2026-12-09T10:00:02.000000Z"), "2026-12-09T10:00:01Z")).toBe(
      false,
    );
  });

  it("is unread when marked, and not for a session never visited", () => {
    expect(isSessionUnread(visited(null, true), "2026-12-09T10:00:01Z")).toBe(true);
    expect(isSessionUnread(visited(null), "2026-12-09T10:00:01Z")).toBe(false);
    expect(isSessionUnread(null, "2026-12-09T10:00:01Z")).toBe(false);
  });
});

describe("sessionVisitWatermark", () => {
  it("rewinds a marked-unread session before any activity", () => {
    expect(sessionVisitWatermark(visited("2026-12-09T10:00:00.000000Z", true))).toBe(
      "1970-01-01T00:00:00.000Z",
    );
    expect(sessionVisitWatermark(visited("2026-12-09T10:00:00.000000Z"))).toBe(
      "2026-12-09T10:00:00.000000Z",
    );
    expect(sessionVisitWatermark(null)).toBeUndefined();
  });
});
