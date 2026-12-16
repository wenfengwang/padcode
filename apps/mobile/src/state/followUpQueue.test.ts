import { paddockMessageMetadata } from "@t3tools/client-runtime/paddock-timeline";
import { OrchestrationMessageContext } from "@t3tools/contracts";
import type { UserEvent } from "@t3tools/padcode-api/contract/events";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";
import type { SessionQueue } from "@t3tools/padcode-api/contract/queue";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
  listener: null as null | {
    readonly onEvent?: (event: UserEvent) => void;
    readonly onLoad?: () => void;
  },
  unsubscribe: vi.fn(),
  fetchQueues: vi.fn(),
  appendQueuedMessage: vi.fn(),
  replaceQueuedMessage: vi.fn(),
  deleteQueuedMessage: vi.fn(),
  sendQueuedMessageNow: vi.fn(),
  resumeQueue: vi.fn(),
  fetchQueuedAttachment: vi.fn(),
  beginQueuedRunEdit: vi.fn(),
}));

vi.mock("../padcodeEvents", () => ({
  subscribePadcodeEvents: (listener: typeof api.listener) => {
    api.listener = listener;
    return api.unsubscribe;
  },
}));
vi.mock("../padcodeApi", () => ({
  fetchQueues: api.fetchQueues,
  appendQueuedMessage: api.appendQueuedMessage,
  replaceQueuedMessage: api.replaceQueuedMessage,
  deleteQueuedMessage: api.deleteQueuedMessage,
  sendQueuedMessageNow: api.sendQueuedMessageNow,
  resumeQueue: api.resumeQueue,
  fetchQueuedAttachment: api.fetchQueuedAttachment,
  padcodeBearerToken: () => "padcode-token",
  authorizationHeaders: (token: string | null) =>
    token === null ? {} : { authorization: `Bearer ${token}` },
  queuedAttachmentUrl: (sessionId: string, messageId: string, index: number) =>
    `https://api.test/sessions/${sessionId}/queue/${messageId}/attachments/${index}`,
}));
vi.mock("./queued-run-edit", () => ({ beginQueuedRunEdit: api.beginQueuedRunEdit }));

import { appAtomRegistry } from "./atom-registry";
import {
  beginFollowUpEdit,
  getFollowUpQueue,
  queuedAttachmentImageSource,
  queueFollowUp,
  queuedAttachmentUploads,
  readQueuedEditAttachments,
  removeFollowUp,
  replaceFollowUp,
  resumeFollowUpQueue,
  sendFollowUpNow,
  startFollowUpQueueSync,
} from "./followUpQueue";

const decodeMessageContext = Schema.decodeSync(OrchestrationMessageContext);

const MESSAGE_A = "msg_01jz000000000000000000000a";
const MESSAGE_B = "msg_01jz000000000000000000000b";

const message = (messageId: string, overrides: { text?: string; sending?: boolean } = {}) => ({
  messageId,
  text: overrides.text ?? `text ${messageId}`,
  metadata: {},
  attachments: [{ name: "shot.png", mediaType: "image/png", size: 3 }],
  createdAt: "2026-12-10T00:00:00.000Z",
  updatedAt: "2026-12-10T00:00:00.000Z",
  sending: overrides.sending ?? false,
});

const queue = (
  sessionId: string,
  messages: SessionQueue["messages"],
  held = false,
): SessionQueue => ({ sessionId, revision: 1, held, messages });

let stop: (() => void) | null = null;

beforeEach(() => {
  stop?.();
  stop = null;
  for (const mock of Object.values(api)) if (typeof mock === "function") mock.mockReset();
  api.listener = null;
});

describe("follow-up queue store", () => {
  it("loads the queues, then follows queue.changed events", async () => {
    api.fetchQueues.mockResolvedValue([queue("ses_1", [message(MESSAGE_A)])]);
    stop = startFollowUpQueueSync();
    api.listener?.onLoad?.();
    await vi.waitFor(() => expect(getFollowUpQueue("ses_1").messages).toHaveLength(1));

    api.listener?.onEvent?.({
      type: "queue.changed",
      queue: queue("ses_1", [message(MESSAGE_A), message(MESSAGE_B)], true),
    } as UserEvent);
    expect(getFollowUpQueue("ses_1")).toMatchObject({ held: true });
    expect(getFollowUpQueue("ses_1").messages.map((item) => item.messageId)).toEqual([
      MESSAGE_A,
      MESSAGE_B,
    ]);

    api.listener?.onEvent?.({ type: "queue.changed", queue: queue("ses_1", []) } as UserEvent);
    expect(getFollowUpQueue("ses_1")).toMatchObject({
      sessionId: "ses_1",
      held: false,
      messages: [],
    });
  });

  it("ignores other events", async () => {
    api.fetchQueues.mockResolvedValue([]);
    stop = startFollowUpQueueSync();
    api.listener?.onLoad?.();
    api.listener?.onEvent?.({
      type: "readState.changed",
      readState: { sessionId: "ses_1", visitedAt: null, unreadAt: null },
    } as unknown as UserEvent);
    await vi.waitFor(() => expect(api.fetchQueues).toHaveBeenCalled());
    expect(getFollowUpQueue("ses_1").messages).toEqual([]);
  });
});

describe("follow-up queue commands", () => {
  it("queues a message with its attachments base64-encoded and applies the answer", async () => {
    api.appendQueuedMessage.mockResolvedValue({
      messageId: MESSAGE_A,
      queue: queue("ses_2", [message(MESSAGE_A)]),
    });
    const id = await queueFollowUp("ses_2", "next", [
      { name: "a.txt", mediaType: "text/plain", data: new Uint8Array([104, 105]) },
    ]);
    expect(id).toBe(MESSAGE_A);
    expect(api.appendQueuedMessage).toHaveBeenCalledWith("ses_2", {
      text: "next",
      attachments: [{ name: "a.txt", mediaType: "text/plain", data: "aGk=" }],
    });
    expect(getFollowUpQueue("ses_2").messages).toHaveLength(1);
  });

  it("queues text alone without an attachments field", async () => {
    api.appendQueuedMessage.mockResolvedValue({
      messageId: MESSAGE_A,
      queue: queue("ses_3", [message(MESSAGE_A)]),
    });
    await queueFollowUp("ses_3", "only text", []);
    expect(api.appendQueuedMessage).toHaveBeenCalledWith("ses_3", { text: "only text" });
  });

  it("routes edit, delete, send now and resume to their API calls", async () => {
    api.replaceQueuedMessage.mockResolvedValue(queue("ses_4", [message(MESSAGE_A, { text: "b" })]));
    await replaceFollowUp("ses_4", MESSAGE_A, "b", { text: "b written" }, []);
    expect(api.replaceQueuedMessage).toHaveBeenCalledWith("ses_4", MESSAGE_A, {
      text: "b",
      metadata: { text: "b written" },
      attachments: [],
    });
    expect(getFollowUpQueue("ses_4").messages[0]?.text).toBe("b");

    await replaceFollowUp("ses_4", MESSAGE_A, "c", { text: "c" }, [], "2026-12-10T00:00:00.000Z");
    expect(api.replaceQueuedMessage).toHaveBeenLastCalledWith("ses_4", MESSAGE_A, {
      text: "c",
      metadata: { text: "c" },
      attachments: [],
      ifUpdatedAt: "2026-12-10T00:00:00.000Z",
    });

    api.sendQueuedMessageNow.mockResolvedValue(
      queue("ses_4", [message(MESSAGE_A, { sending: true })]),
    );
    await sendFollowUpNow("ses_4", MESSAGE_A);
    expect(api.sendQueuedMessageNow).toHaveBeenCalledWith("ses_4", MESSAGE_A);
    expect(getFollowUpQueue("ses_4").messages[0]?.sending).toBe(true);

    api.deleteQueuedMessage.mockResolvedValue(queue("ses_4", [], true));
    await removeFollowUp("ses_4", MESSAGE_A);
    expect(api.deleteQueuedMessage).toHaveBeenCalledWith("ses_4", MESSAGE_A);
    expect(getFollowUpQueue("ses_4")).toMatchObject({ held: true, messages: [] });

    api.resumeQueue.mockResolvedValue(queue("ses_4", []));
    await resumeFollowUpQueue("ses_4");
    expect(api.resumeQueue).toHaveBeenCalledWith("ses_4", undefined);
    expect(getFollowUpQueue("ses_4").held).toBe(false);

    await resumeFollowUpQueue("ses_4", { afterSend: true });
    expect(api.resumeQueue).toHaveBeenLastCalledWith("ses_4", { afterSend: true });
  });

  it("keeps the queue when a command fails", async () => {
    api.appendQueuedMessage.mockResolvedValue({
      messageId: MESSAGE_A,
      queue: queue("ses_5", [message(MESSAGE_A)]),
    });
    await queueFollowUp("ses_5", "x", []);
    api.deleteQueuedMessage.mockRejectedValue(new Error("gone"));
    await expect(removeFollowUp("ses_5", MESSAGE_A)).rejects.toThrow("gone");
    expect(getFollowUpQueue("ses_5").messages).toHaveLength(1);
  });

  it("reads an edit's kept attachments back by their index, as the types they were queued with", async () => {
    api.fetchQueuedAttachment.mockResolvedValue({
      data: new Uint8Array([1, 2, 3]),
      mediaType: "application/octet-stream",
    });
    const files = await readQueuedEditAttachments("ses_6", MESSAGE_A, [
      {
        type: "image",
        id: `${MESSAGE_A}:1`,
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 3,
      },
    ]);
    expect(api.fetchQueuedAttachment).toHaveBeenCalledWith("ses_6", MESSAGE_A, 1);
    expect(files).toEqual([
      { name: "shot.png", mediaType: "application/octet-stream", data: new Uint8Array([1, 2, 3]) },
    ]);
  });
});

describe("queued attachment images", () => {
  it("loads a queued image with the app's token, cached per revision of its message", () => {
    expect(queuedAttachmentImageSource("ses_1", MESSAGE_A, 2, "2026-12-10T00:00:00.000Z")).toEqual({
      uri: `https://api.test/sessions/ses_1/queue/${MESSAGE_A}/attachments/2`,
      cacheKey: `https://api.test/sessions/ses_1/queue/${MESSAGE_A}/attachments/2@2026-12-10T00:00:00.000Z`,
      headers: { authorization: "Bearer padcode-token" },
    });
  });
});

describe("beginFollowUpEdit", () => {
  it("opens a queued message in the composer with its attachments", async () => {
    api.appendQueuedMessage.mockResolvedValue({
      messageId: MESSAGE_A,
      queue: queue("ses_7", [
        message(MESSAGE_A, { text: "fix it" }),
        message(MESSAGE_B, { sending: true }),
      ]),
    });
    await queueFollowUp("ses_7", "fix it", []);

    expect(beginFollowUpEdit("env:ses_7", "ses_7", MESSAGE_A)).toBe(true);
    const [threadKey, edit, runs] = api.beginQueuedRunEdit.mock.calls[0]!;
    expect(threadKey).toBe("env:ses_7");
    expect(edit).toEqual({
      runId: MESSAGE_A,
      messageId: MESSAGE_A,
      originalText: "fix it",
      updatedAt: "2026-12-10T00:00:00.000Z",
      existingAttachments: [
        {
          type: "image",
          id: `${MESSAGE_A}:0`,
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 3,
        },
      ],
    });
    expect(appAtomRegistry.get(runs)).toEqual([
      { id: MESSAGE_A, status: "queued" },
      { id: MESSAGE_B, status: "sending" },
    ]);
  });

  it("opens a queued message with the text and chips the user wrote, not the prompt it sends", async () => {
    const context = decodeMessageContext({
      version: 1,
      records: [
        {
          version: 1,
          contextId: "ctx_1",
          kind: "terminal",
          label: "Terminal 1 lines 1-2",
          terminalId: "term-1",
          terminalLabel: "Terminal 1",
          lineStart: 1,
          lineEnd: 2,
          text: "npm ERR!",
        },
      ],
    });
    const written = "see @terminal:ctx_1";
    const sent = projectComposerContextForProvider({ text: written, records: context.records });
    api.appendQueuedMessage.mockResolvedValue({
      messageId: MESSAGE_A,
      queue: queue("ses_8", [
        {
          ...message(MESSAGE_A, { text: sent }),
          metadata: paddockMessageMetadata(written, context),
        },
      ]),
    });
    await queueFollowUp("ses_8", sent, []);

    expect(beginFollowUpEdit("env:ses_8", "ses_8", MESSAGE_A)).toBe(true);
    const [, edit] = api.beginQueuedRunEdit.mock.calls[0]!;
    expect(edit).toMatchObject({ originalText: written, context });
  });

  it("refuses a message that is being sent or is not queued here", () => {
    expect(beginFollowUpEdit("env:ses_7", "ses_7", MESSAGE_B)).toBe(false);
    expect(beginFollowUpEdit("env:ses_7", "ses_7", "msg_01jz00000000000000000000zz")).toBe(false);
    expect(api.beginQueuedRunEdit).not.toHaveBeenCalled();
  });
});

describe("queued attachment uploads", () => {
  class DataUrlReader {
    result: string | null = null;
    error: Error | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    readAsDataURL(blob: Blob) {
      if (blob.size === 0) {
        this.error = new Error("gone");
        queueMicrotask(() => this.onerror?.());
        return;
      }
      void Blob.prototype.arrayBuffer.call(blob).then((bytes) => {
        this.result = `data:${blob.type};base64,${Buffer.from(bytes).toString("base64")}`;
        this.onload?.();
      });
    }
  }

  // React Native's Blob has no arrayBuffer().
  const reactNativeBlob = (bytes: ReadonlyArray<number>, type: string) =>
    Object.defineProperty(new Blob([new Uint8Array(bytes)], { type }), "arrayBuffer", {
      value: () => {
        throw new TypeError("arrayBuffer is not a function");
      },
    });

  it("sends bytes and Blobs as base64, reading a Blob through FileReader", async () => {
    vi.stubGlobal("FileReader", DataUrlReader);
    try {
      await expect(
        queuedAttachmentUploads([
          { name: "a.bin", data: new Uint8Array([1, 2, 3]) },
          { name: "shot.png", mediaType: "image/png", data: reactNativeBlob([4, 5, 6], "") },
        ]),
      ).resolves.toEqual([
        { name: "a.bin", mediaType: "application/octet-stream", data: "AQID" },
        { name: "shot.png", mediaType: "image/png", data: "BAUG" },
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("names the file it could not read", async () => {
    vi.stubGlobal("FileReader", DataUrlReader);
    try {
      await expect(
        queuedAttachmentUploads([{ name: "gone.png", data: reactNativeBlob([], "image/png") }]),
      ).rejects.toThrow("Could not read 'gone.png'.");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
