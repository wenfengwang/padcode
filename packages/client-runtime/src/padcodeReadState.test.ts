import { AtomRegistry } from "effect/reactivity";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createPadcodeReadState,
  isSessionUnread,
  type ReadStateEventsListener,
  type SessionListUpdate,
  type SessionReadState,
  type SessionReadStateUpdate,
  sessionVisitWatermark,
} from "./padcodeReadState.ts";

const visited = (lastVisitedAt: string | null, markedUnread = false): SessionReadState => ({
  sessionId: "ses_1",
  lastVisitedAt,
  markedUnread,
});

function harness(entries: ReadonlyArray<SessionReadState> = []) {
  const registry = AtomRegistry.make();
  let listener: ReadStateEventsListener | null = null;
  const fetchReadState = vi.fn(() => Promise.resolve(entries));
  const putReadState = vi.fn((_sessionId: string, _update: SessionReadStateUpdate) =>
    Promise.resolve(undefined),
  );
  const readState = createPadcodeReadState({
    registry,
    label: "test",
    fetchReadState,
    putReadState,
    subscribe: (next) => {
      listener = next;
      return () => {
        listener = null;
      };
    },
  });
  return {
    registry,
    readState,
    fetchReadState,
    putReadState,
    listener: () => listener!,
    entry: (sessionId: string) => registry.get(readState.sessionReadStateAtom(sessionId)),
  };
}

describe("isSessionUnread", () => {
  it("is unread after activity later than the last visit or when marked", () => {
    expect(isSessionUnread(visited("2026-12-09T10:00:00Z"), "2026-12-09T10:00:01Z")).toBe(true);
    expect(isSessionUnread(visited("2026-12-09T10:00:02Z"), "2026-12-09T10:00:01Z")).toBe(false);
    expect(isSessionUnread(visited(null, true), "2026-12-09T10:00:01Z")).toBe(true);
    expect(isSessionUnread(visited(null), "2026-12-09T10:00:01Z")).toBe(false);
    expect(isSessionUnread(null, "2026-12-09T10:00:01Z")).toBe(false);
  });
});

describe("sessionVisitWatermark", () => {
  it("rewinds a marked-unread session before any activity", () => {
    expect(sessionVisitWatermark(visited("2026-12-09T10:00:00Z", true))).toBe(
      "1970-01-01T00:00:00.000Z",
    );
    expect(sessionVisitWatermark(visited("2026-12-09T10:00:00Z"))).toBe("2026-12-09T10:00:00Z");
    expect(sessionVisitWatermark(null)).toBeUndefined();
  });
});

describe("createPadcodeReadState", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime("2026-12-09T12:00:00.000Z");
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("loads when the events stream asks and keeps changes that arrive during the load", async () => {
    const h = harness([visited("2026-12-09T09:00:00Z")]);
    const stop = h.readState.startReadStateSync();
    h.listener().onLoad();
    h.listener().onChange({ sessionId: "ses_2", lastVisitedAt: null, markedUnread: true });
    await vi.runAllTimersAsync();

    expect(h.entry("ses_1")?.lastVisitedAt).toBe("2026-12-09T09:00:00Z");
    expect(h.entry("ses_2")?.markedUnread).toBe(true);
    stop();
    expect(h.entry("ses_1")).toBeNull();
  });

  it("keeps personal activity through optimistic visits and cancels unsent visits on sign-out", async () => {
    const h = harness();
    const stop = h.readState.startReadStateSync();
    const at = "2026-12-09T11:00:00Z";
    h.listener().onChange({ ...visited(null), latestUserAuthoredMessageAt: at });
    h.readState.trackSessionVisit("ses_1", null);
    h.readState.trackSessionVisit("ses_1", null);
    expect(h.entry("ses_1")?.latestUserAuthoredMessageAt).toBe(at);
    stop();
    await vi.runAllTimersAsync();
    expect(h.putReadState).toHaveBeenCalledTimes(1);
  });

  it("retries a failed load", async () => {
    const h = harness();
    h.fetchReadState.mockRejectedValueOnce(new Error("offline"));
    h.readState.startReadStateSync();
    h.listener().onLoad();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(h.fetchReadState).toHaveBeenCalledTimes(2);
  });

  it("marks a visit locally at once and sends it, never moving the watermark back", () => {
    const h = harness();
    h.readState.markSessionVisited("ses_1", "2026-12-09T13:00:00.000Z");
    expect(h.entry("ses_1")).toEqual({
      sessionId: "ses_1",
      lastVisitedAt: "2026-12-09T13:00:00.000Z",
      markedUnread: false,
    });
    expect(h.putReadState).toHaveBeenLastCalledWith("ses_1", {
      lastVisitedAt: "2026-12-09T13:00:00.000Z",
      markedUnread: false,
    });
    h.readState.markSessionVisited("ses_1", null);
    expect(h.entry("ses_1")?.lastVisitedAt).toBe("2026-12-09T13:00:00.000Z");
  });

  it("throttles tracked visits to one write per 10 seconds, keeping the last", async () => {
    const h = harness();
    h.readState.trackSessionVisit("ses_1", null);
    h.readState.trackSessionVisit("ses_1", null);
    h.readState.trackSessionVisit("ses_1", null);
    expect(h.putReadState).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.putReadState).toHaveBeenCalledTimes(2);
  });

  it("marks unread and cancels a pending visit", async () => {
    const h = harness();
    h.readState.trackSessionVisit("ses_1", null);
    h.readState.trackSessionVisit("ses_1", null);
    h.readState.markSessionUnread("ses_1");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.putReadState.mock.calls.map((call) => call[1])).toEqual([
      { lastVisitedAt: "2026-12-09T12:00:00.000Z", markedUnread: false },
      { markedUnread: true },
    ]);
    expect(h.entry("ses_1")?.markedUnread).toBe(true);
  });

  it("reloads after a failed write", async () => {
    const h = harness();
    h.readState.startReadStateSync();
    h.putReadState.mockRejectedValueOnce(new Error("offline"));
    h.readState.markSessionUnread("ses_1");
    await vi.runAllTimersAsync();
    expect(h.fetchReadState).toHaveBeenCalledTimes(1);
  });

  it("places a session in the user's own list at once; visits keep it; a refusal rejects and reloads", async () => {
    const h = harness([visited("2026-12-09T11:00:00.000Z")]);
    const stop = h.readState.startReadStateSync();
    const authored = "2026-12-09T10:00:00.000Z";
    h.listener().onChange({
      ...visited("2026-12-09T11:00:00.000Z"),
      latestUserAuthoredMessageAt: authored,
    });
    const pin: SessionListUpdate = {
      pinned: true,
      pinOrder: "m",
      settled: false,
      snoozedUntil: null,
      unsettled: true,
    };
    await h.readState.updateSessionList("ses_1", pin);
    expect(h.putReadState).toHaveBeenLastCalledWith("ses_1", pin);
    const placed = {
      sessionId: "ses_1",
      lastVisitedAt: "2026-12-09T11:00:00.000Z",
      markedUnread: false,
      latestUserAuthoredMessageAt: authored,
      pinnedAt: "2026-12-09T12:00:00.000Z",
      pinOrder: "m",
      unsettledAt: "2026-12-09T12:00:00.000Z",
    };
    expect(h.entry("ses_1")).toEqual(placed);

    await h.readState.updateSessionList("ses_1", { snoozedUntil: "2026-12-10T08:00:00.000Z" });
    h.readState.markSessionVisited("ses_1", null);
    h.readState.markSessionUnread("ses_1");
    expect(h.entry("ses_1")).toEqual({
      ...placed,
      lastVisitedAt: "2026-12-09T12:00:00.000Z",
      markedUnread: true,
      snoozedUntil: "2026-12-10T08:00:00.000Z",
    });
    await h.readState.updateSessionList("ses_1", {
      pinned: false,
      pinOrder: null,
      autoSettle: false,
    });
    expect(h.entry("ses_1")?.pinnedAt).toBeUndefined();
    expect(h.entry("ses_1")?.pinOrder).toBeUndefined();
    expect(h.entry("ses_1")?.autoSettleDisabledAt).toBe("2026-12-09T12:00:00.000Z");

    h.putReadState.mockRejectedValueOnce(new Error("no longer a member"));
    await expect(h.readState.updateSessionList("ses_1", { settled: true })).rejects.toThrow(
      "no longer a member",
    );
    await vi.runAllTimersAsync();
    expect(h.fetchReadState).toHaveBeenCalledTimes(1);
    expect(h.entry("ses_1")).toEqual(visited("2026-12-09T11:00:00.000Z"));
    stop();
  });
});
