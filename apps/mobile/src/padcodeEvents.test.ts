import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { expoFetch } = vi.hoisted(() => ({ expoFetch: vi.fn() }));

vi.mock("expo/fetch", () => ({ fetch: expoFetch }));

import { setPadcodeBearerToken, setPadcodeUnauthorizedHandler } from "./padcodeApi";
import {
  reconnectPadcodeEvents,
  ServerSentEventParser,
  subscribePadcodeEvents,
} from "./padcodeEvents";

function streamResponse() {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start: (next) => {
      controller = next;
    },
  });
  const encoder = new TextEncoder();
  return {
    response: new Response(body, { headers: { "content-type": "text/event-stream" } }),
    send: (text: string) => controller.enqueue(encoder.encode(text)),
  };
}

const flush = async () => {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
};

describe("ServerSentEventParser", () => {
  it("splits events across chunks and line endings", () => {
    const parser = new ServerSentEventParser();
    expect(parser.push('id: 1\ndata: {"a"')).toEqual([]);
    expect(parser.push(":1}\n\n: comment\r\nid: 2\r\ndata: x\r\ndata: y\r")).toEqual([
      { id: "1", data: '{"a":1}' },
    ]);
    expect(parser.push("\n\r\n")).toEqual([{ id: "2", data: "x\ny" }]);
  });

  it("keeps the last id for events without one and ignores empty events", () => {
    const parser = new ServerSentEventParser();
    expect(parser.push("id: 7\n\ndata: z\n\n")).toEqual([{ id: "7", data: "z" }]);
  });
});

describe("subscribePadcodeEvents", () => {
  beforeEach(() => {
    vi.stubEnv("EXPO_PUBLIC_PADCODE_API_URL", "https://api.example.test");
    setPadcodeBearerToken("app-token");
    expoFetch.mockReset();
  });
  afterEach(() => {
    setPadcodeBearerToken(null);
    setPadcodeUnauthorizedHandler(null);
    vi.unstubAllEnvs();
  });

  it("streams with the bearer, loads once live and delivers changes", async () => {
    const stream = streamResponse();
    expoFetch.mockResolvedValue(stream.response);
    const onLoad = vi.fn();
    const onEvent = vi.fn();
    const stop = subscribePadcodeEvents({ onLoad, onEvent });
    await flush();

    const [url, init] = expoFetch.mock.calls[0]!;
    expect(url).toBe("https://api.example.test/events");
    expect(init.headers).toEqual({
      accept: "text/event-stream",
      authorization: "Bearer app-token",
    });

    stream.send('id: 4\ndata: {"type":"ready","cursor":4}\n\n');
    await flush();
    expect(onLoad).toHaveBeenCalledTimes(1);

    stream.send(
      'id: 5\ndata: {"type":"readState.changed","readState":{"sessionId":"ses_1","lastVisitedAt":null,"markedUnread":true}}\n\n',
    );
    await flush();
    expect(onEvent).toHaveBeenCalledWith(
      {
        type: "readState.changed",
        readState: { sessionId: "ses_1", lastVisitedAt: null, markedUnread: true },
      },
      5,
    );
    stop();
    expect(expoFetch.mock.calls[0]![1].signal.aborted).toBe(true);
  });

  it("resumes from the cursor on a forced reconnect", async () => {
    const first = streamResponse();
    const second = streamResponse();
    expoFetch.mockResolvedValueOnce(first.response).mockResolvedValueOnce(second.response);
    const onLoad = vi.fn();
    const stop = subscribePadcodeEvents({ onLoad });
    await flush();
    first.send('id: 9\ndata: {"type":"ready","cursor":9}\n\n');
    await flush();

    reconnectPadcodeEvents();
    await flush();
    expect(expoFetch).toHaveBeenCalledTimes(2);
    expect(expoFetch.mock.calls[1]![0]).toBe("https://api.example.test/events?since=9");
    expect(expoFetch.mock.calls[0]![1].signal.aborted).toBe(true);

    second.send('id: 9\ndata: {"type":"ready","cursor":9}\n\n');
    await flush();
    expect(onLoad).toHaveBeenCalledTimes(1);
    stop();
  });

  it("reports a refused token", async () => {
    const onUnauthorized = vi.fn();
    setPadcodeUnauthorizedHandler(onUnauthorized);
    expoFetch.mockResolvedValue(new Response(null, { status: 401 }));
    const stop = subscribePadcodeEvents({});
    await flush();
    expect(onUnauthorized).toHaveBeenCalledTimes(1);
    stop();
  });
});
