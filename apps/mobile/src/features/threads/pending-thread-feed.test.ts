import { describe, expect, it } from "vite-plus/test";
import type { InputItem, TurnHead } from "@paddockai/client";
import {
  paddockQueuedInputs,
  paddockTimelineCache,
  paddockVisibleTurnItems,
  type PaddockTimelineNode,
} from "@t3tools/client-runtime/paddock-timeline";
import {
  CommandId,
  ComposerContextId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { buildThreadFeed } from "../../lib/threadActivity";
import type { QueuedThreadMessage } from "../../state/thread-outbox-model";
import {
  appendAcceptedThreadMessages,
  appendPendingThreadMessages,
  createPendingTurnAppender,
  createThreadFeedGrouping,
  isCompactionCommandFeedEntry,
  selectPendingAcknowledgedMessages,
} from "./pending-thread-feed";
import { resolveUserMessageIntentBadge } from "./userMessageIntentBadge";

const pending = (id: string): QueuedThreadMessage => ({
  environmentId: EnvironmentId.make("env"),
  threadId: ThreadId.make("thread"),
  messageId: MessageId.make(id),
  commandId: CommandId.make(id),
  text: id,
  attachments: [],
  createdAt: "2026-09-06T10:00:00.000Z",
});

describe("pending timeline messages", () => {
  it("keeps unchanged row identities while text streams and updates adjacent grouping", () => {
    const group = createThreadFeedGrouping();
    const [first, second, third] = appendPendingThreadMessages(
      [],
      [],
      [pending("first"), pending("second"), pending("third")],
    );
    if (first?.type !== "message" || second?.type !== "message" || third?.type !== "message") {
      throw new Error("Expected message rows");
    }
    const reply = {
      ...third,
      id: "reply",
      message: { ...third.message, role: "assistant" as const, text: "start" },
    };
    const initial = group([first, second, reply], {});
    const streamed = group(
      [first, second, { ...reply, message: { ...reply.message, text: "streamed" } }],
      {},
    );
    expect(streamed[0]).toBe(initial[0]);
    expect(streamed[1]).toBe(initial[1]);
    expect(streamed[2]).not.toBe(initial[2]);
    const appended = group([first, second, third, reply], {});
    expect(appended[0]).toBe(initial[0]);
    expect(appended[1]).not.toBe(initial[1]);
    expect(appended[1]?.userMessageGrouping.groupedWithNext).toBe(true);
    expect(appended[2]?.userMessageGrouping.groupedWithPrevious).toBe(true);
    const removed = group([first, second, reply], {});
    expect(removed[1]?.userMessageGrouping.groupedWithNext).toBe(false);
    const steer = {
      ...second,
      message: { ...second.message, inputIntent: "promoted_queued_to_steer" as const },
    };
    const singleSteer = group([first, steer], {});
    const steers = group(
      [{ ...first, message: { ...first.message, inputIntent: "steer" } }, steer],
      {},
    );
    expect(steers[1]?.userMessageGrouping.continuesSteer).toBe(true);
    expect(singleSteer[1]?.userMessageGrouping.continuesSteer).toBe(false);
    expect(steers[1]).not.toBe(singleSteer[1]);
  });

  it("preserves setup, workflow, and compaction grouping boundaries", () => {
    const group = createThreadFeedGrouping();
    const feed = appendPendingThreadMessages([], [], [pending("first"), pending("second")]);
    expect(group(feed, {})[0]?.userMessageGrouping.groupedWithNext).toBe(true);
    for (const options of [{ setupAnchorIndex: 0 }, { workflowOpeningMessageId: "first" }]) {
      const rows = group(feed, options);
      expect(rows[0]?.userMessageGrouping.groupedWithNext).toBe(false);
      expect(rows[1]?.userMessageGrouping.groupedWithPrevious).toBe(false);
    }
    const compact = appendPendingThreadMessages(
      [],
      [],
      [{ ...pending("compact"), text: "/compact" }],
    )[0]!;
    expect(group([feed[0]!, compact], {})[0]?.userMessageGrouping.groupedWithNext).toBe(true);
    expect(
      group([feed[0]!, { ...compact, pendingMessage: undefined }], {})[0]?.userMessageGrouping
        .groupedWithNext,
    ).toBe(false);
  });

  it.each([false, true])(
    "keeps a queued compact command in the pending message row (attachment: %s)",
    (withAttachment) => {
      const queued = {
        ...pending("compact"),
        text: "/compact",
        attachments: withAttachment
          ? [
              {
                id: "image-1",
                type: "image" as const,
                name: "photo.png",
                mimeType: "image/png",
                sizeBytes: 3,
                fileUri: "file:///documents/photo.png",
                previewUri: "file:///documents/photo.png",
              },
            ]
          : [],
      };
      const entry = appendPendingThreadMessages([], [], [queued])[0]!;
      expect(isCompactionCommandFeedEntry(entry)).toBe(false);
      expect(entry.pendingMessage).toEqual(queued);
      if (!withAttachment) {
        expect(isCompactionCommandFeedEntry({ ...entry, pendingMessage: undefined })).toBe(true);
      }
    },
  );

  it("marks the synthetic creation prompt pending without duplicating it", () => {
    const queued = {
      ...pending("creation"),
      creation: {
        projectId: ProjectId.make("project"),
        workspaceMode: "local" as const,
        branch: "main",
        worktreePath: null,
      },
    };
    const prompt = appendPendingThreadMessages([], [], [queued])[0]!;
    const synthetic = { ...prompt, pendingMessage: undefined };
    const result = appendPendingThreadMessages([synthetic], [synthetic], [queued]);
    expect(result).toHaveLength(1);
    expect(result[0]?.pendingMessage).toEqual(queued);
    expect(result[0]?.acknowledged).toBe(false);
  });

  it("keeps a new thread's first message attachments after delivery until the server copy loads", () => {
    const video = {
      id: "video-1",
      type: "file" as const,
      name: "clip.mp4",
      mimeType: "video/mp4",
      sizeBytes: 3,
      fileUri: "file:///documents/clip.mp4",
    };
    const creation = {
      ...pending("creation"),
      attachments: [video],
      creation: {
        projectId: ProjectId.make("project"),
        workspaceMode: "worktree" as const,
        branch: "main",
        worktreePath: null,
      },
    };
    const synthetic = {
      ...appendPendingThreadMessages([], [], [creation])[0]!,
      pendingMessage: undefined,
    };
    // Delivered and caught up by sequence, but the server's copy is not projected yet.
    const result = appendAcceptedThreadMessages([synthetic], [], creation);
    expect(result).toHaveLength(1);
    expect(result[0]?.pendingMessage?.attachments).toEqual([video]);
    expect(result[0]?.acknowledged).toBe(true);
  });

  it("retains context records while a message is waiting for delivery", () => {
    const record = {
      version: 1 as const,
      kind: "mention" as const,
      contextId: ComposerContextId.make("setup-file"),
      label: "Checkout.tsx",
      path: "src/Checkout.tsx",
    };
    const context = { version: 1 as const, records: [record] };
    const text = "[Checkout.tsx](t3-context://v1/mention/setup-file)";
    const entries = appendPendingThreadMessages([], [], [{ ...pending("context"), text, context }]);
    const entry = entries[0];
    expect(entry?.type).toBe("message");
    if (entry?.type !== "message") throw new Error("Expected a pending message");
    expect(entry.message.text).toBe(text);
    expect(entry.message.context).toEqual(context);
  });

  it("shows the attachments a queued message was sent with, beside its context", () => {
    const shot = {
      type: "image" as const,
      id: "msg_q-0",
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 3,
    };
    const context = {
      version: 1 as const,
      records: [
        {
          version: 1 as const,
          kind: "image" as const,
          contextId: ComposerContextId.make("ctx_shot"),
          label: "shot.png",
          attachmentId: "msg_q-0",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 3,
        },
      ],
    };
    const [imageOnly, withChip] = appendPendingThreadMessages(
      [],
      [],
      [
        { ...pending("msg_image"), text: "", sentAttachments: [{ ...shot, id: "msg_image-0" }] },
        {
          ...pending("msg_q"),
          text: "see ![shot.png](t3-context://v1/image/ctx_shot)",
          context,
          sentAttachments: [shot],
        },
      ],
    );
    expect(imageOnly?.type === "message" && imageOnly.message.attachments).toEqual([
      { ...shot, id: "msg_image-0" },
    ]);
    expect(withChip?.type === "message" && withChip.message).toMatchObject({
      attachments: [shot],
      context,
    });
    expect(appendPendingThreadMessages([], [], [pending("plain")])[0]).toMatchObject({
      message: { attachments: [] },
    });
  });

  it("keeps pending messages after newer agent activity in queue order", () => {
    const activity = {
      type: "thinking",
      runId: null,
      id: "thinking",
      createdAt: "2026-09-06T11:00:00.000Z",
    } as const;
    const entries = appendPendingThreadMessages(
      [activity],
      [],
      [pending("first"), pending("second")],
    );
    expect(entries.map((entry) => entry.id)).toEqual(["thinking", "first", "second"]);
    expect(entries[1]?.pendingMessage?.text).toBe("first");
  });

  it("places a pending message before runs that started after it", () => {
    const template = appendPendingThreadMessages([], [], [pending("template")])[0]!;
    if (template.type !== "message") throw new Error("Expected a message row");
    const served = (id: string, role: "user" | "assistant", runId: string, createdAt: string) => ({
      type: "message" as const,
      id,
      createdAt,
      message: {
        ...template.message,
        id: MessageId.make(id),
        role,
        text: id,
        createdAt,
        updatedAt: createdAt,
        runId: RunId.make(runId),
      },
    });
    const feed = [
      served("asked", "user", "run-a", "2026-09-06T09:00:00.000Z"),
      served("answered", "assistant", "run-a", "2026-09-06T09:00:05.000Z"),
      served("from-web", "user", "run-b", "2026-09-06T10:30:00.000Z"),
      served("web-reply", "assistant", "run-b", "2026-09-06T10:30:05.000Z"),
    ];
    const later = { ...pending("later"), createdAt: "2026-09-06T11:00:00.000Z" };

    expect(
      appendPendingThreadMessages(feed, feed, [pending("first"), pending("second"), later]).map(
        (entry) => entry.id,
      ),
    ).toEqual(["asked", "answered", "first", "second", "from-web", "web-reply", "later"]);

    const running = [
      served("working", "user", "run-c", "2026-09-06T09:59:00.000Z"),
      served("still-working", "assistant", "run-c", "2026-09-06T10:05:00.000Z"),
    ];
    expect(
      appendPendingThreadMessages(running, running, [pending("queued")]).map((entry) => entry.id),
    ).toEqual(["working", "still-working", "queued"]);
  });

  it("reuses the message id and suppresses the pending copy when delivery appears", () => {
    const queued = pending("sent");
    const optimistic = appendPendingThreadMessages([], [], [queued])[0]!;
    const delivered = { ...optimistic, pendingMessage: undefined };
    expect(appendPendingThreadMessages([delivered], [delivered], [queued])).toEqual([delivered]);
    expect(appendPendingThreadMessages([], [delivered], [queued])).toEqual([]);
  });

  it("stops showing an acknowledged message once the thread catches up, even when the feed hides it", () => {
    // A rolled-back or cancelled queued run keeps its message in projection.messages
    // while its user_message item leaves the visible feed.
    const echoed = pending("rolled-back");
    // A bounded projection pages an applied message out; it must not come back as pending.
    const pagedOut = { ...pending("paged-out"), sequence: 40 };
    const waiting = { ...pending("waiting"), sequence: 50 };
    const shown = selectPendingAcknowledgedMessages([echoed, pagedOut, waiting], {
      threadKey: "env:thread",
      queuedMessages: [],
      sequence: 45,
      projectedMessages: [{ id: echoed.messageId }],
    });
    expect(shown).toEqual([waiting]);
    expect(appendPendingThreadMessages([], [], shown).map((entry) => entry.id)).toEqual([
      "waiting",
    ]);
  });

  it("holds the run's rows after a sent message until the run shows", () => {
    const appendTurn = createPendingTurnAppender();
    const sent = appendPendingThreadMessages([], [], [pending("sent")]);
    const held = appendTurn(sent, { zen: false });
    expect(held.map((entry) => [entry.id, "label" in entry ? entry.label : null])).toEqual([
      ["sent", null],
      ["pending-fold:sent", null],
      ["live-activity-row", "Sending…"],
    ]);
    expect(appendTurn(sent, { zen: false })[1]).toBe(held[1]);
    const delivered = sent.map((entry) => ({ ...entry, acknowledged: true }));
    expect(appendTurn(delivered, { zen: true }).map((entry) => entry.id)).toEqual([
      "sent",
      "live-activity-row",
    ]);
    // A working run already shows its own rows.
    const thinking = {
      type: "thinking",
      runId: null,
      id: "thinking",
      createdAt: "2026-09-06T11:00:00.000Z",
    } as const;
    const working = appendPendingThreadMessages([thinking], [], [pending("queued")]);
    expect(appendTurn(working, { zen: false })).toBe(working);
  });
});

describe("a message sent to an idle Paddock session", () => {
  const stamp = { occurredAt: "2026-12-18T10:00:00.000Z", recordedAt: "2026-12-18T10:00:00.000Z" };
  const turn = (id: string, open: boolean, entries: PaddockTimelineNode[] = []) =>
    ({
      kind: "turn",
      turn: {
        id,
        threadId: "main",
        generation: 1,
        index: 0,
        origin: "user",
        triggers: null,
        harnessTurnId: null,
        state: open ? "running" : "completed",
        reason: null,
        error: null,
        stats: null,
        results: [],
        stoppedBy: null,
        startedAt: stamp,
        endedAt: open ? null : stamp,
        position: `${id}_0`,
      } as unknown as TurnHead,
      entries: entries as never,
    }) satisfies PaddockTimelineNode;
  const input = (id: string, text: string, edit: Partial<InputItem>): PaddockTimelineNode => ({
    kind: "item",
    item: {
      id,
      threadId: "main",
      turnId: null,
      at: stamp,
      position: `${id}_1`,
      kind: "input",
      message: { kind: "user.text", text, target: null, reason: null, metadata: {} },
      actor: { kind: "user", id: "usr_1", name: null },
      state: "accepted",
      queuedDuringTurn: null,
      attachments: [],
      ...edit,
    } as InputItem,
  });
  const earlier = turn("trn_0", false, [input("msg_0", "earlier", { turnId: "trn_0" })]);
  const queued = input("msg_idle", "hello", { state: "queued" });
  const accepted = input("msg_idle", "hello", { turnId: "trn_1" });

  it("regroups cached messages for the current viewer without absorbing another user's steer", () => {
    const peer = input("peer", "hello", {
      actor: { kind: "user", id: "usr_2", name: "Robin" },
      turnId: "trn_1",
      queuedDuringTurn: "trn_1",
    });
    const feed = buildThreadFeed(
      paddockVisibleTurnItems({
        sessionId: "ses_1",
        harness: "claude-code",
        nodes: [turn("trn_1", true, [accepted, peer])],
        threads: new Map(),
        tasks: new Map(),
      }),
    );
    const shown = appendPendingThreadMessages(feed, feed, [
      { ...pending("optimistic"), createdAt: "2026-12-18T10:00:03.000Z" },
    ]);
    const group = createThreadFeedGrouping();
    const mine = group(shown, { viewerId: "usr_1" });
    expect(mine[0]?.userMessageGrouping.groupedWithNext).toBe(false);
    expect(mine[1]?.userMessageGrouping.groupedWithNext).toBe(false);
    expect(group(shown, { viewerId: "usr_2" })[1]?.userMessageGrouping.groupedWithNext).toBe(true);
  });

  it("stays one sent bubble at the end of the feed, never a pending queued one", () => {
    const cache = paddockTimelineCache();
    const optimistic = {
      id: MessageId.make("msg_idle"),
      role: "user" as const,
      text: "hello",
      streaming: false,
      createdAt: "2026-12-18T10:00:01.000Z",
      updatedAt: "2026-12-18T10:00:01.000Z",
    };
    const frames = [
      { nodes: [earlier], openTurnId: null, anchored: [optimistic] },
      { nodes: [earlier, queued], openTurnId: null, anchored: [] },
      { nodes: [earlier, turn("trn_1", true), queued], openTurnId: "trn_1", anchored: [] },
      { nodes: [earlier, turn("trn_1", true, [accepted])], openTurnId: "trn_1", anchored: [] },
    ];
    for (const frame of frames) {
      expect(paddockQueuedInputs(frame)).toEqual([]);
      const rows = paddockVisibleTurnItems(
        {
          sessionId: "ses_1",
          harness: "claude-code",
          nodes: frame.nodes,
          threads: new Map(),
          tasks: new Map(),
        },
        cache,
      );
      const feed = buildThreadFeed(rows, { anchoredMessages: frame.anchored });
      const shown = appendPendingThreadMessages(feed, feed, []);
      const messages = shown.filter((entry) => entry.type === "message");
      expect(messages.map((entry) => entry.id)).toEqual(["msg_0", "msg_idle"]);
      const [, sent] = messages;
      expect(sent?.pendingMessage).toBeUndefined();
      expect(
        resolveUserMessageIntentBadge(
          sent?.message.inputIntent,
          sent?.message.projectedItem?.item.status,
        ),
      ).toBeNull();
    }
  });
});
