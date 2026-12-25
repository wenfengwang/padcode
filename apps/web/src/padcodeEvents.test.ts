import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

class FakeStream {
  static instances: FakeStream[] = [];
  readonly url: string;
  readonly headers: Headers;
  readonly signal: AbortSignal;
  private controller!: ReadableStreamDefaultController<Uint8Array>;
  readonly body = new ReadableStream<Uint8Array>({
    start: (controller) => {
      this.controller = controller;
    },
  });
  constructor(url: URL | string, init: RequestInit) {
    this.url = String(url);
    this.headers = new Headers(init.headers);
    this.signal = init.signal!;
    this.signal.addEventListener("abort", () => this.controller.error(new Error("aborted")));
    FakeStream.instances.push(this);
  }
  get closed() {
    return this.signal.aborted;
  }
  emit(data: unknown, id = "") {
    const frame = `${id ? `id: ${id}\n` : ""}data: ${JSON.stringify(data)}\n\n`;
    this.controller.enqueue(new TextEncoder().encode(frame));
  }
  fail() {
    this.controller.error(new Error("dropped"));
  }
}

const fakeFetch = (url: URL | string, init: RequestInit) =>
  Promise.resolve(new Response(new FakeStream(url, init).body, { status: 200 }));

vi.mock("./padcodeApi", () => ({
  padcodeApiUrl: (path: string) => `http://api.test${path}`,
  padcodeRequestHeaders: (init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", "Bearer app-token");
    return Promise.resolve(headers);
  },
}));

const readStateChanged = {
  type: "readState.changed",
  readState: { sessionId: "s", lastVisitedAt: null, markedUnread: true },
};

const flush = () => vi.advanceTimersByTimeAsync(0);

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", fakeFetch);
  FakeStream.instances = [];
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
    await flush();
    expect(FakeStream.instances).toHaveLength(1);
    const source = FakeStream.instances[0]!;
    expect(source.url).toBe("http://api.test/events");
    expect(source.headers.get("authorization")).toBe("Bearer app-token");
    source.emit({ type: "ready", cursor: 4 });
    await flush();
    expect(first.onLoad).toHaveBeenCalledTimes(1);
    expect(second.onLoad).toHaveBeenCalledTimes(1);
    source.emit(readStateChanged, "5");
    await flush();
    expect(first.onEvent).toHaveBeenCalledWith(readStateChanged, 5);
    source.emit({ type: "unknown.thing" }, "6");
    await flush();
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

  it("never resumes another account's stream when a previous listener outlives sign-out", async () => {
    const { activatePadcodeAccount } = await import("./state/padcodeAuth");
    const { subscribePadcodeEvents } = await import("./padcodeEvents");
    const me = {
      userId: "first",
      email: "first@example.test",
      projectId: "p",
      paddockBaseUrl: "https://paddock.invalid",
    };
    activatePadcodeAccount({ status: "authenticated", me });
    const stopFirst = subscribePadcodeEvents({});
    await flush();
    const first = FakeStream.instances[0]!;
    first.emit({ type: "ready", cursor: 7 });
    await flush();
    activatePadcodeAccount({ status: "authenticated", me: { ...me, userId: "second" } });
    const listener = { onLoad: vi.fn() };
    const stopSecond = subscribePadcodeEvents(listener);
    await flush();
    expect(first.closed).toBe(true);
    expect(listener.onLoad).not.toHaveBeenCalled();
    expect(FakeStream.instances[1]!.url).toBe("http://api.test/events");
    stopFirst();
    stopSecond();
    activatePadcodeAccount(null);
  });

  it("resumes from the cursor without reloading, and reloads on resync", async () => {
    const { subscribePadcodeEvents } = await import("./padcodeEvents");
    const listener = { onLoad: vi.fn(), onEvent: vi.fn(), onResume: vi.fn() };
    const stop = subscribePadcodeEvents(listener);
    await flush();
    const first = FakeStream.instances[0]!;
    first.emit({ type: "ready", cursor: 4 });
    first.emit(readStateChanged, "7");
    await flush();
    first.fail();
    await flush();
    await vi.advanceTimersByTimeAsync(1_000);
    const second = FakeStream.instances[1]!;
    expect(second.url).toBe("http://api.test/events?since=7");
    second.emit({ type: "ready", cursor: 7 });
    await flush();
    expect(listener.onLoad).toHaveBeenCalledTimes(1);
    expect(listener.onResume).toHaveBeenCalledOnce();
    second.emit({ type: "resync", cursor: 9 });
    await flush();
    expect(listener.onLoad).toHaveBeenCalledTimes(2);
    stop();
  });
});
