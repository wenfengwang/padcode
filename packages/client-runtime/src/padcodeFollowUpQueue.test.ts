import { OrchestrationMessageContext } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createPadcodeFollowUpQueues,
  type FollowUpQueue,
  type FollowUpQueueEventsListener,
  followUpAlertState,
  followUpWaitReason,
  queuedAttachmentIndex,
  queuedChatAttachments,
  queuedFollowUpMessage,
  resolveFollowUpDispatch,
} from "./padcodeFollowUpQueue.ts";
import { paddockMessageMetadata } from "./paddockTimeline.ts";

const decodeMessageContext = Schema.decodeSync(OrchestrationMessageContext);

const queue = (
  sessionId: string,
  texts: ReadonlyArray<string>,
  held = false,
  revision = 1,
): FollowUpQueue => ({
  sessionId,
  revision,
  held,
  messages: texts.map((text, index) => ({
    messageId: `msg_${sessionId}_${index}`,
    text,
    metadata: {},
    attachments: [],
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
    sending: false,
  })),
});

function harness(loaded: ReadonlyArray<FollowUpQueue>) {
  const registry = AtomRegistry.make();
  let listener: FollowUpQueueEventsListener | null = null;
  const fetchQueues = vi.fn(() => Promise.resolve(loaded));
  const queues = createPadcodeFollowUpQueues({
    registry,
    label: "test",
    fetchQueues,
    subscribe: (next) => {
      listener = next;
      return () => {
        listener = null;
      };
    },
  });
  return { registry, queues, fetchQueues, listener: () => listener! };
}

describe("createPadcodeFollowUpQueues", () => {
  it("does not apply a response from the last account after sign-out", async () => {
    const { registry, queues } = harness([]);
    const stop = queues.startFollowUpQueueSync();
    const old = Promise.withResolvers<FollowUpQueue>();
    const update = queues.updateQueue(old.promise);
    stop();
    const stopNext = queues.startFollowUpQueueSync();
    old.resolve(queue("ses_a", ["last account"]));
    await expect(update).rejects.toThrow();
    expect(registry.get(queues.queuesAtom).size).toBe(0);
    stopNext();
  });

  it("loads the queues, follows queue.changed and drops an emptied queue", async () => {
    const { registry, queues, fetchQueues, listener } = harness([queue("ses_a", ["one"])]);
    const stop = queues.startFollowUpQueueSync();
    listener().onLoad();
    await vi.waitFor(() =>
      expect(registry.get(queues.sessionQueueAtom("ses_a")).messages).toHaveLength(1),
    );
    expect(fetchQueues).toHaveBeenCalledTimes(1);

    listener().onChange(queue("ses_b", ["x", "y"], true));
    expect(registry.get(queues.sessionQueueAtom("ses_b"))).toMatchObject({ held: true });

    listener().onChange(queue("ses_a", [], false, 3));
    expect(registry.get(queues.sessionQueueAtom("ses_a"))).toEqual(queue("ses_a", [], false, 3));
    queues.applyQueue(queue("ses_a", ["stale answer"], false, 2));
    expect(registry.get(queues.sessionQueueAtom("ses_a")).messages).toEqual([]);
    stop();
    expect(registry.get(queues.queuesAtom).size).toBe(0);
  });

  it("keeps a change that arrives while the load is in flight", async () => {
    let resolve!: (queues: ReadonlyArray<FollowUpQueue>) => void;
    const registry = AtomRegistry.make();
    let listener: FollowUpQueueEventsListener | null = null;
    const queues = createPadcodeFollowUpQueues({
      registry,
      label: "test",
      fetchQueues: () => new Promise((done) => (resolve = done)),
      subscribe: (next) => {
        listener = next;
        return () => undefined;
      },
    });
    queues.startFollowUpQueueSync();
    listener!.onLoad();
    listener!.onChange(queue("ses_a", ["newer"], false, 2));
    resolve([queue("ses_a", ["older"], false, 1)]);
    await vi.waitFor(() =>
      expect(registry.get(queues.sessionQueueAtom("ses_a")).messages[0]?.text).toBe("newer"),
    );
  });
});

describe("resolveFollowUpDispatch", () => {
  it("sends straight away when nothing runs and nothing is queued", () => {
    expect(
      resolveFollowUpDispatch({
        defaultBehavior: "queue",
        invert: true,
        running: false,
        queued: 0,
      }),
    ).toBe("steer");
  });

  it("uses the setting while a turn runs, the opposite with the alternate action", () => {
    const running = { running: true, queued: 0 };
    expect(resolveFollowUpDispatch({ defaultBehavior: "steer", invert: false, ...running })).toBe(
      "steer",
    );
    expect(resolveFollowUpDispatch({ defaultBehavior: "steer", invert: true, ...running })).toBe(
      "queue",
    );
    expect(resolveFollowUpDispatch({ defaultBehavior: "queue", invert: false, ...running })).toBe(
      "queue",
    );
  });

  it("queues behind waiting follow-ups when no turn runs, whatever the setting", () => {
    for (const defaultBehavior of ["queue", "steer"] as const) {
      expect(
        resolveFollowUpDispatch({ defaultBehavior, invert: false, running: false, queued: 2 }),
      ).toBe("queue");
    }
  });
});

it("does not guess a wait reason without a waiting follow-up and a known blocker", () => {
  const waiting = queue("ses_1", ["next"]);
  const sending = { ...waiting, messages: [{ ...waiting.messages[0]!, sending: true }] };
  const running = { running: true, queued: 0 };
  expect(followUpWaitReason(queue("ses_1", []), running)).toBeNull();
  expect(followUpWaitReason(sending, running)).toBeNull();
  expect(followUpWaitReason(waiting, undefined)).toBeNull();
  expect(followUpWaitReason(waiting, { running: false, queued: 0 })).toBeNull();
});

describe("followUpAlertState", () => {
  it("is pending while the server still sends queued follow-ups, held while they wait on the user", () => {
    expect(followUpAlertState(queue("ses_1", ["next"]))).toBe("pending");
    expect(followUpAlertState(queue("ses_1", ["next"], true))).toBe("held");
    expect(followUpAlertState(queue("ses_1", [], true))).toBe("none");
    expect(followUpAlertState(undefined)).toBe("none");
  });
});

describe("queuedChatAttachments", () => {
  it("names each queued attachment by its message and index, as the chat would show it", () => {
    const attachments = queuedChatAttachments({
      messageId: "msg_1",
      text: "see these",
      metadata: {},
      attachments: [
        { name: "shot.png", mediaType: "image/png", size: 3 },
        { name: "raw.dng", mediaType: "image/x-adobe-dng", size: 4 },
        { name: "notes.pdf", mediaType: "application/pdf", size: 5 },
      ],
    });
    expect(attachments).toEqual([
      { type: "image", id: "msg_1:0", name: "shot.png", mimeType: "image/png", sizeBytes: 3 },
      { type: "file", id: "msg_1:1", name: "raw.dng", mimeType: "image/x-adobe-dng", sizeBytes: 4 },
      { type: "file", id: "msg_1:2", name: "notes.pdf", mimeType: "application/pdf", sizeBytes: 5 },
    ]);
    expect(attachments.map((attachment) => queuedAttachmentIndex(attachment.id))).toEqual([
      0, 1, 2,
    ]);
  });

  it("shows each attachment as the chip it was queued with, else as the type of its bytes", () => {
    const record = (kind: "image" | "file", name: string, mimeType: string) => ({
      version: 1,
      contextId: `ctx_${kind}`,
      kind,
      label: name,
      attachmentId: `local-${kind}`,
      name,
      mimeType,
      sizeBytes: 3,
    });
    const context = decodeMessageContext({
      version: 1,
      records: [
        record("file", "scan.png", "image/png"),
        record("image", "photo.jpg", "image/jpeg"),
      ],
    });
    const attachments = queuedChatAttachments({
      messageId: "msg_1",
      text: "see these",
      metadata: paddockMessageMetadata("see these", context),
      attachments: [
        { name: "scan.png", mediaType: "image/png", size: 3 },
        { name: "photo.jpg", mediaType: "image/jpeg", size: 3 },
        { name: "shot.png", mediaType: "application/octet-stream", size: 3 },
      ],
    });
    expect(attachments).toMatchObject([
      { type: "file", name: "scan.png", mimeType: "image/png" },
      { type: "image", name: "photo.jpg", mimeType: "image/jpeg" },
      { type: "image", name: "shot.png", mimeType: "image/png" },
    ]);
  });
});

describe("queuedFollowUpMessage", () => {
  it("binds each chip to the queued attachment it claimed, as a sent message binds its chips", () => {
    const context = decodeMessageContext({
      version: 1,
      records: [
        {
          version: 1,
          contextId: "ctx_notes",
          kind: "file",
          label: "notes.pdf",
          attachmentId: "local-notes",
          name: "notes.pdf",
          mimeType: "application/pdf",
          sizeBytes: 5,
        },
      ],
    });
    const view = queuedFollowUpMessage({
      messageId: "msg_1",
      text: "read this",
      metadata: paddockMessageMetadata("read this", context),
      attachments: [
        { name: "shot.png", mediaType: "image/png", size: 3 },
        { name: "notes.pdf", mediaType: "application/pdf", size: 5 },
      ],
    });
    expect(view.text).toBe("read this");
    expect(view.context?.records).toEqual([
      expect.objectContaining({ contextId: "ctx_notes", attachmentId: "msg_1:1" }),
    ]);
    expect(view.attachments).toMatchObject([
      { type: "image", id: "msg_1:0", name: "shot.png" },
      { type: "file", id: "msg_1:1", name: "notes.pdf" },
    ]);
  });
});
