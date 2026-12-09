import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  closed = false;
  private readonly handlers = new Map<string, Array<(event: unknown) => void>>();
  constructor(url: URL | string) {
    this.url = String(url);
    FakeEventSource.instances.push(this);
  }
  addEventListener(type: string, handler: (event: unknown) => void) {
    this.handlers.set(type, [...(this.handlers.get(type) ?? []), handler]);
  }
  close() {
    this.closed = true;
  }
  emit(data: unknown, lastEventId = "") {
    for (const handler of this.handlers.get("message") ?? [])
      handler({ data: JSON.stringify(data), lastEventId });
  }
  fail() {
    for (const handler of this.handlers.get("error") ?? []) handler({});
  }
}

vi.mock("./padcodeApi", () => ({ padcodeApiUrl: (path: string) => `http://api.test${path}` }));

const readStateChanged = {
  type: "readState.changed",
  readState: { sessionId: "s", lastVisitedAt: null, markedUnread: true },
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", FakeEventSource);
  FakeEventSource.instances = [];
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

describe("subscribePadcodeEvents", () => {
  it("shares one connection, loads on ready and forwards events", async () => {
    const { subscribePadcodeEvents } = await import("./padcodeEvents");
    const first = { onLoad: vi.fn(), onEvent: vi.fn() };
    const second = { onLoad: vi.fn(), onEvent: vi.fn() };
    const stopFirst = subscribePadcodeEvents(first);
    const stopSecond = subscribePadcodeEvents(second);
    expect(FakeEventSource.instances).toHaveLength(1);
    const source = FakeEventSource.instances[0]!;
    expect(source.url).toBe("http://api.test/events");
    source.emit({ type: "ready", cursor: 4 });
    expect(first.onLoad).toHaveBeenCalledTimes(1);
    expect(second.onLoad).toHaveBeenCalledTimes(1);
    source.emit(readStateChanged, "5");
    expect(first.onEvent).toHaveBeenCalledWith(readStateChanged);
    source.emit({ type: "unknown.thing" }, "6");
    expect(first.onEvent).toHaveBeenCalledTimes(1);

    const late = { onLoad: vi.fn() };
    const stopLate = subscribePadcodeEvents(late);
    expect(late.onLoad).toHaveBeenCalledTimes(1);

    stopFirst();
    stopSecond();
    expect(source.closed).toBe(false);
    stopLate();
    expect(source.closed).toBe(true);
  });

  it("resumes from the cursor without reloading, and reloads on resync", async () => {
    const { subscribePadcodeEvents } = await import("./padcodeEvents");
    const listener = { onLoad: vi.fn(), onEvent: vi.fn() };
    const stop = subscribePadcodeEvents(listener);
    const first = FakeEventSource.instances[0]!;
    first.emit({ type: "ready", cursor: 4 });
    first.emit(readStateChanged, "7");
    first.fail();
    expect(first.closed).toBe(true);
    vi.advanceTimersByTime(1_000);
    const second = FakeEventSource.instances[1]!;
    expect(second.url).toBe("http://api.test/events?since=7");
    second.emit({ type: "ready", cursor: 7 });
    expect(listener.onLoad).toHaveBeenCalledTimes(1);
    second.emit({ type: "resync", cursor: 9 });
    expect(listener.onLoad).toHaveBeenCalledTimes(2);
    stop();
  });
});
