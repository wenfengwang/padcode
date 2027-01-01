import { describe, expect, it } from "vite-plus/test";

import type {
  Actor,
  AgentCommitAcceptedData,
  Item,
  KnownMarker,
  KnownMessage,
  LayerConfig,
  LiveContext,
  Marker,
  MessageItem,
  PlanItem,
  Session,
  SessionErrorRaisedData,
  SessionQuestionAskedItem,
  SessionSnapshot,
  SystemMessage,
  Task,
  Thread,
  TurnHead,
} from "@paddockai/client";
import {
  ComposerContextId,
  EnvironmentId,
  MessageId,
  OrchestrationMessageContext,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { Entry } from "@paddockai/react";
import { mFallback } from "gt-i18n";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import {
  formatComposerContextReference,
  projectComposerContextForProvider,
} from "@t3tools/shared/composerContextReferences";

import recorded from "./paddockTimeline.test-fixture.json" with { type: "json" };
import { resolveUserMessagePresentation } from "./userMessage.ts";
import { turnItemNeedsDetailFetch } from "./work-log/itemDetail.ts";
import {
  paddockErrorTitle,
  paddockSendFailureMessage,
  paddockSubagentFacts,
  paddockTextPhases,
  paddockTimelineAttachmentRefs,
  PaddockTimelineSink,
  paddockUsageLimitRun,
  paddockPendingUserInput,
  paddockQuestionAnswer,
  paddockQuestionDraftAnswers,
  paddockQueuedInputBlockedReasons,
  paddockQueuedInputs,
  paddockAttachmentMessageId,
  paddockAttachmentRefs,
  paddockTokenUsage,
  paddockTimelineCache,
  paddockVisibleTurnItems,
  type PaddockInputItem,
  type PaddockTimelineCache,
  type PaddockTimelineEntry,
  type PaddockTimelineInput,
  type PaddockTimelineNode,
  type PaddockTimelineView,
  paddockInputMessage,
  paddockMessageMetadata,
  paddockMessageView,
  stampTime,
  subagentReport,
} from "./paddockTimeline.ts";

/** A claude-code session recorded from a local Paddock: plan, shell, file write and read, a subagent, a background task. */
const recordedClaudeSession = recorded as unknown as SessionSnapshot;

function inputOf(snapshot: SessionSnapshot): PaddockTimelineInput {
  const nodes: PaddockTimelineNode[] = snapshot.turns.map(({ items, ...turn }) => ({
    kind: "turn",
    turn,
    entries: [...items]
      .sort((a, b) => a.position.localeCompare(b.position))
      .map((item) => ({ kind: "item", item })),
  }));
  for (const item of snapshot.queue) nodes.push({ kind: "item", item });
  return {
    sessionId: snapshot.id,
    harness: snapshot.harness,
    nodes,
    threads: new Map(snapshot.threads.map((thread) => [thread.id, thread])),
    tasks: new Map(snapshot.tasks.map((task) => [task.id, task])),
  };
}

type ItemOf<Kind extends KnownMessage["kind"]> = MessageItem & {
  readonly message: Extract<KnownMessage, { kind: Kind }>;
};

function recordedItems<Kind extends KnownMessage["kind"]>(kind: Kind) {
  return recordedClaudeSession.turns[0]!.items.filter(
    (item): item is ItemOf<Kind> => item.message?.kind === kind,
  );
}

const recordedTurn = recordedClaudeSession.turns[0]!;
const recordedInput = recordedItems("user.text")[0] as ItemOf<"user.text"> & {
  readonly actor: Actor;
};

/** The recorded input under another id, which is its message's id too, saying something else. */
const sentInput = (
  id: string,
  message: Partial<ItemOf<"user.text">["message"]> = {},
  edit: Partial<Omit<MessageItem, "message" | "actor">> = {},
) => ({
  ...recordedInput,
  id,
  ...edit,
  message: { ...recordedInput.message, id, ...message },
});

/** Where an item the recording lacks stands: in its turn, behind the turn's own items. */
const ref = {
  threadId: "main",
  turnId: recordedTurn.id,
  at: recordedTurn.startedAt,
  position: "0000000090",
};
const written = { replyTo: null, metadata: {} };

const textItem = (
  id: string,
  {
    state = "complete",
    position = ref.position,
    ...message
  }: Partial<ItemOf<"assistant.text">["message"] & Pick<MessageItem, "state" | "position">> = {},
): Item => ({
  ...ref,
  id,
  state,
  position,
  modelMessageId: id,
  message: {
    ...written,
    id,
    kind: "assistant.text",
    text: id,
    phase: null,
    ...message,
  },
});

const errorItem = (id: string, data: Partial<SessionErrorRaisedData> = {}): Item => ({
  ...ref,
  id,
  type: "session.error.raised",
  state: "complete",
  data: {
    type: "rate_limited",
    message: "Slow down",
    retrying: false,
    attempt: null,
    httpStatus: 429,
    ...data,
  },
});

const planSnapshot = (id: string, ...items: PlanItem[]) =>
  ({
    ...ref,
    id,
    state: "complete",
    message: { ...written, id, kind: "assistant.plan", items },
  }) satisfies Item;

const toolCall = (
  id: string,
  call: Pick<ItemOf<"assistant.tool_call">["message"], "tool" | "rawName" | "input">,
  edit: Partial<MessageItem> = {},
): MessageItem => ({
  ...ref,
  id,
  state: "running",
  message: { ...written, id, kind: "assistant.tool_call", ...call },
  ...edit,
});

const childThread = (id: string): Item => ({
  ...ref,
  id,
  type: "session.thread.started",
  state: "complete",
  data: {
    kind: "subagent",
    harnessSessionId: null,
    parentThreadId: "main",
    spawnedBy: null,
    agentType: null,
    description: null,
    prompt: null,
    background: null,
  },
  spawnedThreadId: "child",
});

/** The recorded session with each item that carries a message of this kind edited. */
function recordedWith<Kind extends KnownMessage["kind"]>(
  kind: Kind,
  edit: (item: ItemOf<Kind>) => Item,
): SessionSnapshot {
  const [turn] = recordedClaudeSession.turns;
  const items = turn!.items.map((item) =>
    item.message?.kind === kind ? edit(item as ItemOf<Kind>) : item,
  );
  return { ...recordedClaudeSession, turns: [{ ...turn!, items }] };
}

const attachment = (name: string, mediaType: string, size = 5) => ({
  name,
  path: `/tmp/${name}`,
  mediaType,
  size,
  sha256: "0",
});

describe("paddockVisibleTurnItems on a recorded claude-code session", () => {
  const rows = paddockVisibleTurnItems(inputOf(recordedClaudeSession));
  const items = rows.map((row) => row.item);

  it("keeps Paddock order and places every row in the session's thread and its turn", () => {
    expect(rows.map((row) => row.position)).toEqual(rows.map((_, index) => index));
    expect(new Set(items.map((item) => item.threadId))).toEqual(
      new Set([recordedClaudeSession.id]),
    );
    expect(new Set(items.map((item) => item.runId))).toEqual(
      new Set([recordedClaudeSession.turns[0]!.id]),
    );
  });

  it("carries each row's full detail, so no row reads T3 orchestration for it", () => {
    expect(items.filter(turnItemNeedsDetailFetch)).toEqual([]);
  });

  it("maps each item kind to the T3 row type the renderers know", () => {
    expect(items.map((item) => item.type)).toEqual([
      "user_message",
      "todo_list",
      "command_execution",
      "file_change",
      "dynamic_tool",
      "subagent",
      "command_execution",
      "command_execution",
      "command_execution",
      "assistant_message",
    ]);
  });

  it("drops plan-keeping tool calls and empty reasoning", () => {
    expect(items.some((item) => item.type === "reasoning")).toBe(false);
    expect(
      items.some(
        (item) =>
          item.type === "dynamic_tool" &&
          (item.toolName === "TaskCreate" || item.toolName === "TaskUpdate"),
      ),
    ).toBe(false);
  });

  it("gives the user message its text and the final answer its text, both settled", () => {
    const user = items[0]!;
    const answer = items.at(-1)!;
    expect(user).toMatchObject({
      type: "user_message",
      status: "completed",
      inputIntent: "turn_start",
    });
    expect(user.type === "user_message" && user.text.startsWith("Please do these steps")).toBe(
      true,
    );
    expect(answer).toMatchObject({
      type: "assistant_message",
      streaming: false,
      status: "completed",
    });
  });

  it("shows shell calls as commands with their output and file writes as file changes", () => {
    const shell = items.find((item) => item.type === "command_execution");
    expect(shell).toMatchObject({
      type: "command_execution",
      input: "echo hello-from-shell && ls / | head -3",
      output: "hello-from-shell\nbin\nbin.usr-is-merged\nboot",
      status: "completed",
    });
    expect(items.find((item) => item.type === "file_change")).toMatchObject({
      type: "file_change",
      fileName: "/home/user/workspace/notes.txt",
      newStr: "alpha\n",
    });
    expect(items.find((item) => item.type === "dynamic_tool")).toMatchObject({ toolName: "Read" });
  });

  const recordedWithReport = (report: unknown) =>
    recordedWith("assistant.tool_call", (item) =>
      item.message.tool === "file_write" && item.result
        ? {
            ...item,
            result: { ...item.result, message: { ...item.result.message, report } },
          }
        : item,
    );
  const reportedFile = "/home/user/workspace/output.txt";
  // Claude Code's tool_use_result for Write and Edit, as Paddock keeps it whole in `report`.
  it.each([
    [
      "create",
      {
        type: "create",
        filePath: reportedFile,
        content: "alpha\n",
        structuredPatch: [],
        originalFile: null,
        userModified: false,
      },
      "add",
    ],
    [
      "update",
      {
        type: "update",
        filePath: reportedFile,
        content: "beta\n",
        structuredPatch: [],
        originalFile: "alpha\n",
        userModified: false,
      },
      "update",
    ],
    [
      "edit",
      {
        filePath: reportedFile,
        oldString: "alpha",
        newString: "beta",
        originalFile: "alpha\n",
        structuredPatch: [
          { oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-alpha", "+beta"] },
        ],
        userModified: false,
        replaceAll: false,
      },
      "update",
    ],
  ])("uses the reported file and operation for a %s result", (_name, report, operation) => {
    const change = paddockVisibleTurnItems(inputOf(recordedWithReport(report))).find(
      (row) => row.item.type === "file_change",
    );
    expect(change?.item).toMatchObject({
      fileName: reportedFile,
      changes: [{ path: reportedFile, operation }],
    });
  });

  it("lists no changed file for a report that names no file, as Pi's edit details", () => {
    const report = { diff: " 1 alpha", patch: "--- notes.txt", firstChangedLine: 1 };
    const change = paddockVisibleTurnItems(inputOf(recordedWithReport(report))).find(
      (row) => row.item.type === "file_change",
    );
    expect(change?.item).toMatchObject({ fileName: "/home/user/workspace/notes.txt" });
    expect(change?.item).not.toHaveProperty("changes");
  });

  it("uses Codex patch changes, including moves, and ignores unrecognized operations", () => {
    const changes = [
      { kind: "update", path: "old.ts", movePath: "new.ts", diff: "" },
      { kind: "add", path: "added.ts", diff: "text" },
      { kind: "delete", path: "gone.ts", diff: "" },
      { kind: "unknown", path: "unconfirmed" },
    ];
    const snapshot = recordedWith("assistant.tool_call", (item) =>
      item.message.tool === "file_write"
        ? { ...item, message: { ...item.message, tool: "file_patch", input: { changes } } }
        : item,
    );
    const change = paddockVisibleTurnItems(inputOf(snapshot)).find(
      (row) => row.item.type === "file_change",
    );
    expect(change?.item).toMatchObject({
      fileName: "new.ts",
      changes: [
        { operation: "update", path: "new.ts", oldPath: "old.ts" },
        { operation: "add", path: "added.ts" },
        { operation: "delete", path: "gone.ts" },
      ],
    });
  });

  it("joins a subagent call to the thread it spawned", () => {
    const subagent = items.find((item) => item.type === "subagent");
    expect(subagent).toMatchObject({
      type: "subagent",
      title: "Compute 6*7",
      prompt: "Compute 6*7 and reply with just the number.",
      status: "completed",
      childThreadId: `${recordedClaudeSession.id}~a1593bb7e12ef3d3a`,
    });
  });

  it("runs a subagent on its session's harness", () => {
    const subagent = paddockVisibleTurnItems({
      ...inputOf(recordedClaudeSession),
      harness: "codex",
    }).find((row) => row.item.type === "subagent")?.item;
    expect(subagent).toMatchObject({ driver: "paddock", providerInstanceId: "codex" });
  });

  it("shows a background task where it started, with its state and output", () => {
    expect(items.filter((item) => item.type === "command_execution")[2]).toMatchObject({
      type: "command_execution",
      input: "sleep 2 && echo bg-done",
      output: "bg-done\n",
      exitCode: 0,
      status: "completed",
      title: "Sleep briefly then print bg-done",
    });
  });

  it("keeps one checklist at the first snapshot with the last snapshot's steps", () => {
    const plans = recordedItems("assistant.plan");
    const first = plans[0]!;
    const last = plans.at(-1)!;
    expect(rows.filter(({ item }) => item.type === "todo_list")).toMatchObject([
      {
        position: 1,
        sourceItemId: first.id,
        item: {
          id: first.id,
          planId: first.id,
          ordinal: 1,
          startedAt: stampTime(first.at),
          updatedAt: stampTime(last.at),
          steps: last.message.items,
        },
      },
    ]);
  });

  it("reads the context meter from the latest turn stats", () => {
    expect(paddockTokenUsage(recordedClaudeSession.turns)).toMatchObject({
      usedTokens: 37056,
      maxTokens: 1000000,
      inputTokens: 10,
      outputTokens: 1487,
      cachedInputTokens: 141790,
    });
  });

  it("reads the context meter from the harness's live context when it reports one", () => {
    const live: LiveContext = {
      usedTokens: 52000,
      windowTokens: 200000,
      autoCompact: { thresholdTokens: null, enabled: true, running: null },
      breakdown: null,
      memoryFiles: null,
    };
    expect(paddockTokenUsage(recordedClaudeSession.turns, live)).toMatchObject({
      usedTokens: 52000,
      maxTokens: 200000,
      inputTokens: 10,
      outputTokens: 1487,
    });
    expect(paddockTokenUsage([], live)).toMatchObject({ usedTokens: 52000, maxTokens: 200000 });
    expect(paddockTokenUsage([], { ...live, usedTokens: null })).toBeNull();
  });
});

describe("paddockAttachmentMessageId", () => {
  it("finds the input an attachment id was made from", () => {
    const [ref] = paddockAttachmentRefs({
      id: "itm-01-abc",
      attachments: [attachment("a.pdf", "application/pdf")],
    });
    expect(ref?.id).toBe("itm-01-abc-0");
    expect(paddockAttachmentMessageId(ref!.id)).toBe("itm-01-abc");
  });
});

describe("paddockVisibleTurnItems while a turn streams", () => {
  const streaming = recordedWith("assistant.text", (item) => ({
    ...item,
    message: { ...item.message, text: "I couldn't" },
    state: "streaming",
  }));

  it("marks streaming text as a streaming assistant message", () => {
    const answer = paddockVisibleTurnItems(inputOf(streaming)).at(-1)!.item;
    expect(answer).toMatchObject({
      type: "assistant_message",
      text: "I couldn't",
      streaming: true,
      status: "running",
      completedAt: null,
    });
  });

  it("shows streaming reasoning only once text arrives", () => {
    const thoughts = (text: string) => {
      const thinking = recordedWith("assistant.reason", (item) => ({
        ...item,
        message: { ...item.message, text },
        state: "streaming",
      }));
      return paddockVisibleTurnItems(inputOf(thinking)).filter(
        (row) => row.item.type === "reasoning",
      );
    };
    expect(thoughts("")).toHaveLength(0);
    expect(thoughts(" \n")).toHaveLength(0);
    expect(thoughts("Checking the logs")[0]?.item).toMatchObject({
      text: "Checking the logs",
      streaming: true,
    });
  });

  it("drops superseded text", () => {
    const superseded = recordedWith("assistant.text", (item) => ({ ...item, state: "superseded" }));
    const types = paddockVisibleTurnItems(inputOf(superseded)).map((row) => row.item.type);
    expect(types).not.toContain("assistant_message");
  });
});

describe("paddockVisibleTurnItems for items the recording lacks", () => {
  it("maps a pending question to an input request with Paddock option ids as values", () => {
    const question: Item = {
      ...ref,
      id: "q_1",
      type: "session.question.asked",
      state: "pending",
      data: {
        questions: [
          {
            id: "color",
            header: null,
            prompt: "Pick a color",
            options: [{ id: "red", label: "Red", description: null }],
            multiSelect: false,
            freeText: true,
          },
        ],
      },
    };
    const [row] = paddockVisibleTurnItems({
      ...inputOf({ ...recordedClaudeSession, turns: [] }),
      nodes: [{ kind: "item", item: question }],
    });
    expect(row!.item).toMatchObject({
      type: "user_input_request",
      status: "waiting",
      runId: null,
      questions: [
        {
          id: "color",
          header: "Question",
          question: "Pick a color",
          options: [{ label: "Red", description: "Red", value: "red" }],
          allowCustomAnswer: true,
        },
      ],
    });
  });

  it("maps errors, compaction and a queued input with an image attachment", () => {
    const compaction: Item = {
      ...ref,
      id: "c_1",
      type: "session.context.compacted",
      state: "complete",
      data: { trigger: "auto", tokensBefore: 1000, tokensAfter: 200 },
    };
    const input = sentInput(
      "msg_q",
      { attachments: [attachment("shot.png", "image/png")] },
      { state: "queued", turnId: null, queuedDuringTurn: "turn_running" },
    );
    const items = paddockVisibleTurnItems({
      ...inputOf({ ...recordedClaudeSession, turns: [] }),
      nodes: [
        { kind: "item", item: errorItem("e_1") },
        { kind: "item", item: compaction },
        { kind: "item", item: input },
      ],
    }).map((row) => row.item);
    expect(items[0]).toMatchObject({
      type: "error",
      status: "failed",
      failure: { class: "usage_limit", message: "Slow down", code: "rate_limited" },
    });
    expect(items[1]).toMatchObject({
      type: "compaction",
      beforeTokenCount: 1000,
      afterTokenCount: 200,
    });
    expect(items[2]).toMatchObject({
      type: "user_message",
      status: "pending",
      inputIntent: "queued_turn",
      attachments: [{ type: "image", id: "msg_q-0", name: "shot.png", mimeType: "image/png" }],
    });
  });

  it("names the scheduled task a user's message was sent for, never an agent's", () => {
    const { actor } = recordedInput;
    const scheduled = (id: string) => sentInput(id, { metadata: { scheduledTask: "sct_1" } });
    const items = paddockVisibleTurnItems({
      ...inputOf({ ...recordedClaudeSession, turns: [] }),
      nodes: [
        { kind: "item", item: { ...scheduled("msg_task"), actor: { ...actor, kind: "user" } } },
        { kind: "item", item: sentInput("msg_typed") },
        { kind: "item", item: { ...scheduled("msg_agent"), actor: { ...actor, kind: "agent" } } },
      ],
    }).map((row) => row.item);
    expect(items[0]).toMatchObject({ type: "user_message", scheduledTaskId: "sct_1" });
    expect(items[1]).not.toHaveProperty("scheduledTaskId");
    expect(items[2]).not.toHaveProperty("scheduledTaskId");
  });

  it("keeps a queued input a stop cancelled as a cancelled message and a steer as sent", () => {
    const input = (id: string, edit: Parameters<typeof sentInput>[2]) =>
      sentInput(id, { text: id }, edit);
    const items = paddockVisibleTurnItems({
      ...inputOf({ ...recordedClaudeSession, turns: [] }),
      nodes: [
        {
          kind: "item",
          item: input("steered", {
            state: "accepted",
            turnId: "turn_running",
            queuedDuringTurn: "turn_running",
          }),
        },
        {
          kind: "item",
          item: input("next turn", {
            state: "accepted",
            turnId: "turn_next",
            queuedDuringTurn: "turn_running",
          }),
        },
        {
          kind: "item",
          item: input("queued", {
            state: "queued",
            turnId: null,
            queuedDuringTurn: "turn_running",
          }),
        },
        { kind: "item", item: input("cancelled", { state: "cancelled", turnId: null }) },
      ],
    }).map((row) => row.item);
    expect(items).toMatchObject([
      { type: "user_message", text: "steered", status: "completed", inputIntent: "steer" },
      { type: "user_message", text: "next turn", status: "completed", inputIntent: "turn_start" },
      { type: "user_message", text: "queued", status: "pending", inputIntent: "queued_turn" },
      {
        type: "user_message",
        text: "cancelled",
        status: "cancelled",
        inputIntent: "queued_turn",
        completedAt: null,
      },
    ]);
  });

  it("shows a running task and a child thread from a thread reference", () => {
    const task = {
      ...recordedClaudeSession.tasks[0]!,
      state: "running",
      reason: null,
      exitCode: null,
      endedAt: null,
    } as Task;
    const thread = {
      ...recordedClaudeSession.threads[1]!,
      id: "child",
      spawnedBy: null,
      state: "running",
      reason: null,
    } as Thread;
    const items = paddockVisibleTurnItems({
      sessionId: recordedClaudeSession.id,
      harness: recordedClaudeSession.harness,
      nodes: [
        {
          kind: "item",
          item: {
            ...ref,
            id: "t_1",
            type: "session.task.started",
            state: "complete",
            data: {
              taskId: task.id,
              kind: task.kind,
              command: task.command,
              description: task.description,
            },
          },
        },
        { kind: "item", item: childThread("r_1") },
      ],
      threads: new Map([[thread.id, thread]]),
      tasks: new Map([[task.id, task]]),
    }).map((row) => row.item);
    expect(items[0]).toMatchObject({
      type: "command_execution",
      status: "running",
      completedAt: null,
    });
    expect(items[1]).toMatchObject({ type: "subagent", status: "running", title: "Compute 6*7" });
  });
});

describe("paddockVisibleTurnItems with a cache", () => {
  it("returns the same row objects for unchanged items and rebuilds changed ones", () => {
    const cache = paddockTimelineCache();
    const first = paddockVisibleTurnItems(inputOf(recordedClaudeSession), cache);
    const streamed = recordedWith("assistant.text", (item) => ({
      ...item,
      message: { ...item.message, text: `${item.message.text}!` },
    }));
    const second = paddockVisibleTurnItems(inputOf(streamed), cache);
    expect(second.slice(0, -1).filter((row, index) => row !== first[index])).toEqual([]);
    expect(second.at(-1)).not.toBe(first.at(-1));
  });
});

describe("Paddock questions", () => {
  const questions = [
    {
      id: "color",
      header: "Color",
      prompt: "Which color?",
      options: [
        { id: "red", label: "Red", description: "Warm" },
        { id: "blue", label: "Blue", description: null },
      ],
      multiSelect: false,
      freeText: true,
    },
    {
      id: "tools",
      header: null,
      prompt: "Which tools?",
      options: [
        { id: "git", label: "Git", description: null },
        { id: "gh", label: "GitHub CLI", description: null },
      ],
      multiSelect: true,
      freeText: false,
    },
    {
      id: "notes",
      header: "Notes",
      prompt: "Anything else?",
      options: [],
      multiSelect: false,
      freeText: true,
    },
  ];
  const at = { occurredAt: "2026-12-09T16:48:21.642Z", recordedAt: "2026-12-09T16:48:21.668Z" };
  const questionItem = (
    state: "pending" | "answered" | "dismissed",
    answers: Record<string, { optionIds: string[]; text?: string }> = {},
  ): SessionQuestionAskedItem => ({
    id: "evt_q",
    threadId: "main",
    turnId: "trn_1",
    at,
    position: "0000000014",
    type: "session.question.asked",
    data: { questions },
    state,
    ...(state === "pending"
      ? {}
      : { answer: { answers, actor: { kind: "user", id: null, name: null }, at } }),
  });

  it("maps a pending question to the composer panel's request", () => {
    expect(
      paddockPendingUserInput(
        { id: "evt_q", threadId: "main", turnId: "trn_1", questions },
        "2026-12-09T10:00:05.000Z",
      ),
    ).toEqual({
      requestId: "evt_q",
      createdAt: "2026-12-09T10:00:05.000Z",
      responseCapability: "live",
      dismissible: true,
      questions: [
        {
          id: "color",
          header: "Color",
          question: "Which color?",
          options: [
            { label: "Red", description: "Warm", value: "red" },
            { label: "Blue", description: "Blue", value: "blue" },
          ],
          multiSelect: false,
          allowCustomAnswer: true,
        },
        {
          id: "tools",
          header: "Question",
          question: "Which tools?",
          options: [
            { label: "Git", description: "Git", value: "git" },
            { label: "GitHub CLI", description: "GitHub CLI", value: "gh" },
          ],
          multiSelect: true,
          allowCustomAnswer: false,
        },
        {
          id: "notes",
          header: "Notes",
          question: "Anything else?",
          options: [],
          multiSelect: false,
          allowCustomAnswer: true,
        },
      ],
    });
  });

  it("maps a question form draft to the panel's draft answers", () => {
    expect(
      paddockQuestionDraftAnswers({
        color: { optionIds: ["red"] },
        tools: { optionIds: ["git", "gh"] },
        notes: { optionIds: [], text: "ship it" },
      }),
    ).toEqual({
      color: { selectedOptionValues: ["red"] },
      tools: { selectedOptionValues: ["git", "gh"] },
      notes: { selectedOptionValues: [], customAnswer: "ship it" },
    });
  });

  it("shows an answered question with its answers and a dismissed one as cancelled", () => {
    const answered = questionItem("answered", {
      color: { optionIds: ["blue"] },
      tools: { optionIds: ["git", "gh"] },
      notes: { optionIds: [], text: "ship it" },
    });
    expect(paddockQuestionAnswer(answered)).toEqual({
      requestId: "evt_q",
      questionTextById: { color: "Which color?", tools: "Which tools?", notes: "Anything else?" },
      answers: { color: "blue", tools: ["git", "gh"], notes: "ship it" },
      attachmentsByQuestionId: {},
    });
    const [answeredRow, dismissedRow] = paddockVisibleTurnItems({
      ...inputOf({ ...recordedClaudeSession, turns: [] }),
      nodes: [
        { kind: "item", item: answered },
        {
          kind: "item",
          item: {
            ...questionItem("dismissed", { color: { optionIds: [] } }),
            id: "evt_q2",
          },
        },
      ],
    });
    expect(answeredRow!.item).toMatchObject({
      type: "user_input_request",
      status: "completed",
      questionAnswer: { answers: { color: "blue" } },
    });
    expect(dismissedRow!.item).toMatchObject({ type: "user_input_request", status: "cancelled" });
    expect(dismissedRow!.item).not.toHaveProperty("questionAnswer");
    expect(paddockQuestionAnswer(questionItem("pending"))).toBeUndefined();
  });

  it("leaves out the AskUserQuestion tool call beside its question item", () => {
    const toolCall = recordedItems("assistant.tool_call")[0]!;
    const asked = { ...toolCall, message: { ...toolCall.message, rawName: "AskUserQuestion" } };
    expect(
      paddockVisibleTurnItems({
        ...inputOf({ ...recordedClaudeSession, turns: [] }),
        nodes: [{ kind: "item", item: asked }],
      }),
    ).toEqual([]);
  });
});

const decodeMessageContext = Schema.decodeSync(OrchestrationMessageContext);

describe("subagentReport", () => {
  it("keeps only the report of a Claude Code hand-back", () => {
    const framed = [
      "[Subagent hand-back] The text below is the final report of a subagent. The report follows:",
      "  Found 2 files.",
      "",
      "    - a.ts",
      "agentId: a1 (use SendMessage with to: 'a1' to continue this agent)",
      "<usage>subagent_tokens: 10",
      "tool_uses: 0</usage>",
    ].join("\n");
    expect(subagentReport(framed)).toBe("Found 2 files.\n\n  - a.ts");
  });

  it("drops the agentId trailer of an unframed report and leaves other text alone", () => {
    expect(subagentReport("Done.\nagentId: a1 (use SendMessage)\n<usage>x</usage>")).toBe("Done.");
    expect(subagentReport("Plain result")).toBe("Plain result");
  });
});

describe("user message chips", () => {
  it("binds the image and file chips to the message's attachments in order", () => {
    const file = (id: string, name: string) => ({
      version: 1,
      contextId: `ctx_${id}`,
      kind: "file",
      label: name,
      attachmentId: id,
      name,
      mimeType: "text/plain",
      sizeBytes: 5,
    });
    const context = decodeMessageContext({
      version: 1,
      records: [file("local-2", "b.txt"), file("local-1", "a.txt"), file("local-3", "gone.txt")],
    });
    const input = sentInput("msg_f", {
      attachments: [attachment("a.txt", "text/plain"), attachment("b.txt", "text/plain")],
      metadata: paddockMessageMetadata("see the notes", context),
    });
    const [row] = paddockVisibleTurnItems({
      ...inputOf({ ...recordedClaudeSession, turns: [] }),
      nodes: [{ kind: "item", item: input }],
    });
    const item = row!.item as { readonly context?: OrchestrationMessageContext };
    expect(
      item.context?.records.map((record) =>
        "attachmentId" in record ? record.attachmentId : null,
      ),
    ).toEqual(["msg_f-1", "msg_f-0", "local-3"]);
  });
});

describe("paddockInputMessage", () => {
  const queued = (
    message: { readonly text: string; readonly metadata: Record<string, unknown> },
    attachments: Array<ReturnType<typeof attachment>>,
  ) => sentInput("msg_q", { ...message, attachments }, { state: "queued" });

  it("keeps the attachments of an input sent with no words", () => {
    expect(
      paddockInputMessage(
        queued({ text: "", metadata: {} }, [attachment("shot.png", "image/png")]),
        mFallback,
      ),
    ).toEqual({
      text: "",
      createdBy: "user",
      creationSource: "web",
      author: { userId: null, name: "local" },
      attachments: [
        { type: "image", id: "msg_q-0", name: "shot.png", mimeType: "image/png", sizeBytes: 5 },
      ],
    });
  });

  it("keeps the written text beside the attachments", () => {
    const view = paddockInputMessage(
      queued({ text: "look at this", metadata: {} }, [
        attachment("shot.png", "image/png"),
        attachment("notes.pdf", "application/pdf"),
      ]),
      mFallback,
    );
    expect(view.text).toBe("look at this");
    expect(view.context).toBeUndefined();
    expect(view.attachments).toMatchObject([
      { type: "image", id: "msg_q-0", name: "shot.png" },
      { type: "file", id: "msg_q-1", name: "notes.pdf" },
    ]);
  });

  it("keeps an image chip's context, bound to the attachment it was sent with", () => {
    const context = decodeMessageContext({
      version: 1,
      records: [
        {
          version: 1,
          contextId: "ctx_shot",
          kind: "image",
          label: "shot.png",
          attachmentId: "local-shot",
          name: "shot.png",
          mimeType: "image/png",
          sizeBytes: 3,
        },
      ],
    });
    const written = `see ${formatComposerContextReference({
      kind: "image",
      contextId: ComposerContextId.make("ctx_shot"),
      label: "shot.png",
    })}`;
    const view = paddockInputMessage(
      queued({ text: written, metadata: paddockMessageMetadata(written, context) }, [
        attachment("shot.png", "image/png"),
      ]),
      mFallback,
    );
    expect(view.text).toBe(written);
    expect(view.context?.records).toEqual([
      expect.objectContaining({ contextId: "ctx_shot", kind: "image", attachmentId: "msg_q-0" }),
    ]);
    expect(view.attachments).toMatchObject([{ type: "image", id: "msg_q-0", name: "shot.png" }]);
  });

  it("names a guest as the author of the guest's queued input", () => {
    const input = queued({ text: "hi from a guest", metadata: {} }, []);
    const view = paddockInputMessage(
      { ...input, actor: { kind: "user", id: "guest_0123abcd", name: "Ada" } },
      mFallback,
    );
    expect(view.context?.guest).toMatchObject({ name: "Ada", text: "hi from a guest" });
  });
});

describe("search results and attachment sources", () => {
  const shell = recordedItems("assistant.tool_call").find((item) => item.message.tool === "shell")!;
  const searchRow = (call: {
    readonly tool: string;
    readonly rawName: string;
    readonly input: unknown;
    readonly output: unknown;
    readonly isError?: boolean;
  }) => {
    const { tool, rawName, input, output, isError = false } = call;
    const result = shell.result!;
    const item: Item = {
      ...shell,
      id: "msg_search",
      message: { ...shell.message, tool, rawName, input },
      result: { ...result, message: { ...result.message, output, isError } },
    };
    const [row] = paddockVisibleTurnItems({
      ...inputOf({ ...recordedClaudeSession, turns: [] }),
      nodes: [{ kind: "item", item }],
    });
    return row!.item;
  };

  it("lists the files of a Glob and keeps a Grep listing whole", () => {
    expect(
      searchRow({
        tool: "glob",
        rawName: "Glob",
        input: { pattern: "**/*.ts" },
        output:
          "/w/a.ts\n/w/b.ts\n(Results are truncated. Consider using a more specific path or pattern.)",
      }),
    ).toMatchObject({
      type: "file_search",
      pattern: "**/*.ts",
      results: [
        { fileName: "/w/a.ts" },
        { fileName: "/w/b.ts" },
        {
          fileName: ".",
          preview: "(Results are truncated. Consider using a more specific path or pattern.)",
        },
      ],
    });
    expect(
      searchRow({
        tool: "grep",
        rawName: "Grep",
        input: { pattern: "needle" },
        output: "Found 2 files limit: 100, offset: 0\nsrc/a.ts\nsrc/b.ts",
      }),
    ).toMatchObject({
      results: [
        { fileName: ".", preview: "Found 2 files limit: 100, offset: 0\nsrc/a.ts\nsrc/b.ts" },
      ],
    });
    const counted = "src/a.ts:3\nFound 3 total occurrences across 1 file.\nNote: -c means count.";
    expect(
      searchRow({
        tool: "grep",
        rawName: "Grep",
        input: { pattern: "x", "-c": true },
        output: counted,
      }),
    ).toMatchObject({ results: [{ fileName: ".", preview: counted }] });
  });

  it("keeps the text of a content Grep whole under the searched path", () => {
    for (const [input, output] of [
      [{ pattern: "x", output_mode: "content" }, "src/a.ts:3:const x = 1\nsrc/b.ts:10:x()"],
      [{ pattern: "x", path: "src/a.ts", output_mode: "content" }, "3:const a = 1\n10:const b = 2"],
      [
        { pattern: "at", path: "src", output_mode: "content", "-C": "1" },
        'src/t.ts:10:at()\nsrc/t.ts-11-const t = "10:30:00";',
      ],
    ] as const) {
      expect(searchRow({ tool: "grep", rawName: "Grep", input, output })).toMatchObject({
        results: [{ fileName: input.path ?? ".", preview: output }],
      });
    }
    expect(
      searchRow({
        tool: "grep",
        rawName: "grep",
        input: { pattern: "foo" },
        output: "a.ts:1: foo",
      }),
    ).toMatchObject({ results: [{ fileName: ".", preview: "a.ts:1: foo" }] });
  });

  it("keeps listing notes as one note and drops the summaries", () => {
    expect(
      searchRow({
        tool: "glob",
        rawName: "Glob",
        input: { pattern: "**/*.ts", path: "/w" },
        output: "/w/a.ts\n(Showing 1 of 523 matching files; use a narrower pattern.)",
      }),
    ).toMatchObject({
      results: [
        { fileName: "/w/a.ts" },
        { fileName: "/w", preview: "(Showing 1 of 523 matching files; use a narrower pattern.)" },
      ],
    });
    for (const output of ["No files found matching pattern", "No files found"]) {
      expect(
        searchRow({ tool: "glob", rawName: "find", input: { pattern: "*.x" }, output }),
      ).not.toHaveProperty("results");
    }
    expect(
      searchRow({
        tool: "glob",
        rawName: "Glob",
        input: { pattern: "*" },
        output: "No files.txt\nfound 3 files.md",
      }),
    ).toMatchObject({ results: [{ fileName: "No files.txt" }, { fileName: "found 3 files.md" }] });
  });

  it("keeps output it cannot read, and a failure, whole under the searched path", () => {
    const counted = "src/a.ts:2\n\nFound 2 total occurrences across 1 file.";
    expect(
      searchRow({
        tool: "grep",
        rawName: "Grep",
        input: { pattern: "x", path: "src", output_mode: "count" },
        output: counted,
      }),
    ).toMatchObject({ results: [{ fileName: "src", preview: counted }] });
    expect(
      searchRow({
        tool: "grep",
        rawName: "Grep",
        input: { pattern: "(" },
        output: "regex parse error",
        isError: true,
      }),
    ).toMatchObject({
      status: "failed",
      results: [{ fileName: ".", preview: "regex parse error" }],
    });
    expect(
      searchRow({
        tool: "glob",
        rawName: "Glob",
        input: { pattern: "*.x" },
        output: "No files found",
      }),
    ).not.toHaveProperty("results");
  });

  it("lists the pages of a Claude Code WebSearch once each, and Codex's results", () => {
    const links = (entries: unknown) => `Links: ${JSON.stringify(entries)}`;
    expect(
      searchRow({
        tool: "web_search",
        rawName: "WebSearch",
        input: { query: "effect schema" },
        output: [
          'Web search results for query: "effect schema"',
          "",
          links([
            { title: "Schema", url: "https://effect.website/docs/schema" },
            { title: "Repo", url: "https://github.com/Effect-TS/effect" },
          ]),
          links([{ title: "Schema again", url: "https://effect.website/docs/schema" }]),
          "",
          "A summary of the pages.",
        ].join("\n"),
      }),
    ).toMatchObject({
      type: "web_search",
      patterns: ["effect schema"],
      results: [
        { title: "Schema", url: "https://effect.website/docs/schema" },
        { title: "Repo", url: "https://github.com/Effect-TS/effect" },
      ],
    });
    expect(
      searchRow({
        tool: "web_search",
        rawName: "webSearch",
        input: { query: "q" },
        output: { results: [{ title: "T", url: "https://t.example", snippet: "S" }] },
      }),
    ).toMatchObject({ results: [{ title: "T", url: "https://t.example", snippet: "S" }] });
    expect(
      searchRow({
        tool: "web_search",
        rawName: "webSearch",
        input: { query: "q" },
        output: { results: null },
      }),
    ).not.toHaveProperty("results");
    expect(
      searchRow({
        tool: "web_search",
        rawName: "webSearch",
        input: { query: "q" },
        output: { results: null },
        isError: true,
      }),
    ).not.toHaveProperty("results");
    expect(
      searchRow({
        tool: "web_search",
        rawName: "web_search",
        input: { query: "q" },
        output: [
          { type: "web_search_result", title: "A", url: "https://a.example", page_age: null },
          { type: "search_result", title: "B", source: "https://b.example", content: [] },
        ],
      }),
    ).toMatchObject({
      results: [
        { title: "A", url: "https://a.example" },
        { title: "B", url: "https://b.example" },
      ],
    });
    expect(
      searchRow({
        tool: "web_search",
        rawName: "web_search",
        input: { query: "q" },
        output: { type: "web_search_tool_result_error", error_code: "max_uses_exceeded" },
        isError: true,
      }),
    ).toMatchObject({ status: "failed", results: [{ snippet: "max_uses_exceeded" }] });
    expect(
      searchRow({
        tool: "web_search",
        rawName: "WebSearch",
        input: { query: "q" },
        output: "Search is unavailable here.",
      }),
    ).toMatchObject({ results: [{ snippet: "Search is unavailable here." }] });
  });

  it("gives a message's attachments the source its chips carry", () => {
    const snapShot = {
      kind: "snap-shot",
      capturedAt: "2026-12-15T00:00:00.000Z",
      appName: "Safari",
      windowTitle: "Docs",
    };
    const record = (id: string, kind: "image" | "file", name: string, mimeType: string) => ({
      version: 1,
      contextId: `ctx_${id}`,
      kind,
      label: name,
      attachmentId: id,
      name,
      mimeType,
      sizeBytes: 5,
      ...(kind === "image" ? { source: snapShot } : { source: { _tag: "pasted-text" } }),
    });
    const context = decodeMessageContext({
      version: 1,
      records: [
        record("local-1", "image", "shot.png", "image/png"),
        record("local-2", "file", "pasted-text.txt", "text/plain"),
      ],
    });
    const input = sentInput("msg_s", {
      attachments: [
        attachment("shot.png", "image/png"),
        attachment("pasted-text.txt", "text/plain"),
      ],
      metadata: paddockMessageMetadata("see these", context),
    });
    const [row] = paddockVisibleTurnItems({
      ...inputOf({ ...recordedClaudeSession, turns: [] }),
      nodes: [{ kind: "item", item: input }],
    });
    expect(row!.item).toMatchObject({
      type: "user_message",
      attachments: [
        { type: "image", id: "msg_s-0", source: snapShot },
        { type: "file", id: "msg_s-1", source: { _tag: "pasted-text" } },
      ],
    });
  });

  it("keeps an attachment with a file chip a file, and no chip makes one an image", () => {
    const record = (kind: "image" | "file", name: string, mimeType: string) => ({
      version: 1,
      contextId: `ctx_${name.replace(".", "_")}`,
      kind,
      label: name,
      attachmentId: `local-${name.replace(".", "-")}`,
      name,
      mimeType,
      sizeBytes: 5,
    });
    const context = decodeMessageContext({
      version: 1,
      records: [
        record("file", "scan.png", "image/png"),
        record("image", "photo.jpg", "image/jpg"),
        record("image", "shot.webp", "image/webp"),
      ],
    });
    const input = sentInput("msg_k", {
      attachments: [
        attachment("scan.png", "image/png"),
        attachment("photo.jpg", "image/jpg"),
        attachment("shot.webp", "image/webp"),
      ],
      metadata: paddockMessageMetadata("see these", context),
    });
    const [row] = paddockVisibleTurnItems({
      ...inputOf({ ...recordedClaudeSession, turns: [] }),
      nodes: [{ kind: "item", item: input }],
    });
    expect(row!.item).toMatchObject({
      attachments: [
        { type: "file", id: "msg_k-0", name: "scan.png" },
        { type: "file", id: "msg_k-1", name: "photo.jpg" },
        { type: "image", id: "msg_k-2", name: "shot.webp" },
      ],
    });
  });

  it("keeps images a provider cannot read as files, as the composer staged them", () => {
    const input = sentInput("msg_m", {
      attachments: [
        attachment("shot.PNG", "IMAGE/PNG"),
        attachment("logo.svg", "image/svg+xml"),
        attachment("raw.dng", "image/x-adobe-dng"),
      ],
    });
    const [row] = paddockVisibleTurnItems({
      ...inputOf({ ...recordedClaudeSession, turns: [] }),
      nodes: [{ kind: "item", item: input }],
    });
    expect(row!.item).toMatchObject({
      attachments: [
        { type: "image", name: "shot.PNG" },
        { type: "file", name: "logo.svg", mimeType: "image/svg+xml" },
        { type: "file", name: "raw.dng", mimeType: "image/x-adobe-dng" },
      ],
    });
  });
});

describe("Paddock message metadata", () => {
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

  it("carries the written text and the chips, and shows them back", () => {
    const metadata = paddockMessageMetadata("see @terminal:ctx_1", context);
    expect(metadata).toEqual({ text: "see @terminal:ctx_1", context });
    const sent = projectComposerContextForProvider({
      text: "see @terminal:ctx_1",
      records: context.records,
    });
    expect(paddockMessageView(sent, metadata)).toEqual({ text: "see @terminal:ctx_1", context });
  });

  it("accepts chips but not a forged author or guest from writable metadata", () => {
    const metadata = {
      text: "see @terminal:ctx_1",
      context: {
        ...context,
        guest: { guestMessageId: "forged", name: "Pat", text: "not mine" },
      },
      author: { id: "viewer", name: "Pat" },
    };
    expect(paddockMessageView("sent", metadata)).toEqual({ text: metadata.text, context });
    const message = paddockInputMessage(
      {
        ...recordedInput,
        actor: { kind: "user", id: "viewer-2", name: "Sam@example.com" },
        message: { ...recordedInput.message, metadata: { ...metadata, scheduledTask: "forged" } },
      },
      mFallback,
    );
    expect(resolveUserMessagePresentation({ ...message, role: "user" }, "viewer")).toMatchObject({
      text: metadata.text,
      authorName: "Sam",
    });
    expect(resolveUserMessagePresentation({ ...message, role: "user" }, "viewer-2")).toEqual({
      text: metadata.text,
      attribution: "automation",
    });
  });

  it("always carries the written text, and the chips only when there are any", () => {
    expect(paddockMessageMetadata("hello", undefined)).toEqual({ text: "hello" });
    expect(paddockMessageMetadata("hello", { version: 1, records: [] })).toEqual({
      text: "hello",
    });
    expect(paddockMessageView("hello", { text: "hello" })).toEqual({ text: "hello" });
    expect(paddockMessageView("hello", {})).toEqual({ text: "hello" });
    expect(paddockMessageView("hello", { text: "other", context: { version: 2 } })).toEqual({
      text: "other",
    });
  });

  const citation = {
    version: 1 as const,
    environmentId: EnvironmentId.make("agt_1"),
    threadId: ThreadId.make("ses_1"),
    messageId: MessageId.make("msg_1"),
    text: "the build fails on node 26",
    comment: "record this in the spec",
    start: 0,
    end: 26,
    prefix: "",
    suffix: "",
  };

  it("shows a quoted assistant reply as its quote link, not the expanded prompt (#267)", () => {
    const written = `${serializeAssistantCitation(citation)} please`;
    const sent = projectComposerContextForProvider({ text: written, records: [] });
    expect(sent).toContain("<assistant_citations>");
    const metadata = paddockMessageMetadata(written, undefined);
    expect(metadata).toEqual({ text: written });
    expect(paddockMessageView(sent, metadata)).toEqual({ text: written });
  });

  it("shows a message from its metadata, whatever its body says", () => {
    const written = `look ${serializeAssistantCitation(citation)} please`;
    const body = `${expandAssistantCitationsForProvider(written)}\n\nAttached file: /home/user/.paddock-code/attachments/a.png`;
    expect(paddockMessageView(body, { app: "paddock-code", text: written })).toEqual({
      text: written,
    });
    expect(paddockMessageView(body, { app: "paddock-code", text: "" })).toEqual({ text: "" });
  });

  it("reads the quotes back from a message that has only the expanded prompt", () => {
    const written = `look ${serializeAssistantCitation(citation)} please`;
    const sent = expandAssistantCitationsForProvider(written);
    expect(paddockMessageView(sent, { app: "paddock-code" })).toEqual({ text: written });
    expect(paddockMessageView(sent, undefined)).toEqual({ text: written });
  });
});

describe("Paddock facts on the timeline", () => {
  const { items: _items, ...head } = recordedTurn;
  const at = head.startedAt;
  const turnOf = (
    items: ReadonlyArray<Item>,
    edit: Partial<TurnHead> = {},
  ): PaddockTimelineNode => ({
    kind: "turn",
    turn: { ...head, ...edit } as TurnHead,
    entries: items.map((item): PaddockTimelineEntry => ({ kind: "item", item })),
  });
  const rows = (nodes: PaddockTimelineNode[], extra: Partial<PaddockTimelineInput> = {}) =>
    paddockVisibleTurnItems({
      sessionId: recordedClaudeSession.id,
      harness: recordedClaudeSession.harness,
      nodes,
      threads: new Map(),
      tasks: new Map(),
      ...extra,
    }).map((row) => row.item);
  const resultOf = (text: string, position: string): TurnHead["results"][number] => ({
    id: `result ${position}`,
    at,
    position,
    data: {
      subtype: "success",
      isError: false,
      text,
      usage: null,
      costUsd: null,
      durationMs: null,
    },
  });
  const phaseOf = (items: ReturnType<typeof rows>) =>
    items.map((item) => (item.type === "assistant_message" ? (item.phase ?? null) : item.type));

  it("marks the answer of a settled turn: Codex phase, Pi stop reason, Claude Code result, else the last text", () => {
    expect(
      phaseOf(
        rows([
          turnOf([
            textItem("a", { phase: "commentary" }),
            textItem("b", { phase: "final_answer" }),
          ]),
        ]),
      ),
    ).toEqual(["commentary", "final_answer"]);
    expect(
      phaseOf(
        rows([
          turnOf([textItem("a"), textItem("b")], {
            modelMessageStops: { a: "toolUse", b: "stop" },
          }),
        ]),
      ),
    ).toEqual(["commentary", "final_answer"]);
    const results = [resultOf("answer", "c")];
    expect(
      phaseOf(
        rows([
          turnOf([textItem("answer", { position: "a" }), textItem("sign-off", { position: "b" })], {
            results,
          }),
        ]),
      ),
    ).toEqual(["final_answer", null]);
    expect(phaseOf(rows([turnOf([textItem("a"), textItem("b")])]))).toEqual([null, "final_answer"]);
    expect(
      phaseOf(rows([turnOf([textItem("a"), textItem("b")], { state: "running", endedAt: null })])),
    ).toEqual([null, null]);
    expect(paddockTextPhases({ ...head, endedAt: null } as TurnHead, []).size).toBe(0);
  });

  it("matches Claude results to completed text in their own position interval", () => {
    const items = [
      textItem("first", { position: "a", text: "Same words" }),
      textItem("progress", { position: "c", text: "Same words" }),
      textItem("second", { position: "d", text: "Done" }),
      textItem("partial", { position: "f", state: "unfinished" }),
      textItem("comment", { position: "h", phase: "commentary" }),
      textItem("last", { position: "j", phase: "final_answer" }),
    ];
    const results = [
      resultOf("Same words", "b"),
      resultOf("Done", "e"),
      resultOf("partial", "g"),
      resultOf("comment", "i"),
      resultOf("last", "k"),
    ];
    expect(phaseOf(rows([turnOf(items, { results })]))).toEqual([
      "final_answer",
      null,
      "final_answer",
      null,
      "commentary",
      "final_answer",
    ]);
    expect(phaseOf(rows([turnOf(items, { results, state: "running", endedAt: null })]))).toEqual([
      null,
      null,
      null,
      null,
      "commentary",
      "final_answer",
    ]);
    const unmatched = [resultOf("not loaded", "b"), resultOf("Same words", "bb")];
    expect(phaseOf(rows([turnOf(items.slice(0, 3), { results: unmatched })]))).toEqual([
      null,
      null,
      "final_answer",
    ]);
  });

  it("never matches a turn's only result to text written after it", () => {
    const items = [
      textItem("answer", { position: "a", text: "Same words" }),
      textItem("progress", { position: "c", text: "Same words" }),
      textItem("last", { position: "d", text: "Done" }),
    ];
    const success = resultOf("Same words", "b");
    const failure = { ...success, data: { ...success.data, subtype: "error", isError: true } };
    for (const result of [success, failure]) {
      for (const state of ["failed", "stopped", "completed"] as const) {
        const edit = { results: [result], state, reason: "harness_failed" } as Partial<TurnHead>;
        expect(phaseOf(rows([turnOf(items, edit)])).slice(0, 3)).toEqual([
          "final_answer",
          null,
          null,
        ]);
      }
    }
    const unmatched = { results: [resultOf("Done", "b")] };
    expect(
      phaseOf(
        rows([turnOf(items, { ...unmatched, state: "failed", reason: "harness_failed" })]),
      ).slice(0, 3),
    ).toEqual([null, null, null]);
    expect(phaseOf(rows([turnOf(items, unmatched)]))).toEqual([null, null, "final_answer"]);
  });

  it("matches a retried answer to its complete text, not the superseded one", () => {
    const items = [
      textItem("cut", { position: "a", text: "Same words", state: "superseded" }),
      textItem("retried", { position: "b", text: "Same words" }),
      textItem("progress", { position: "d", text: "Same words" }),
    ];
    const turn = turnOf(items, {
      results: [resultOf("Same words", "c")],
      state: "failed",
      reason: "harness_failed",
    });
    expect(phaseOf(rows([turn])).slice(0, 2)).toEqual(["final_answer", null]);
  });

  it("shows an unfinished reply as interrupted, not complete", () => {
    expect(rows([turnOf([textItem("cut", { state: "unfinished" })])])[0]).toMatchObject({
      type: "assistant_message",
      status: "interrupted",
      streaming: false,
    });
  });

  it("shows system inputs as notices and leaves stops and compactions out", () => {
    const input = (message: PaddockInputItem["message"]): PaddockTimelineNode => ({
      kind: "item",
      item: { ...recordedInput, id: message.id, message },
    });
    const system = (reason: string) =>
      input({
        ...written,
        id: `sys_${reason}`,
        kind: "system",
        text: "What Paddock wrote.",
        reason: reason as SystemMessage["reason"],
      });
    const items = rows([
      system("interrupted"),
      system("rolled_back"),
      system("recreated"),
      system("conversation_lost"),
      system("template_available"),
      system("change_not_live"),
      system("version_start_failed"),
      system("inbox_failed"),
      system("a_reason_of_a_newer_paddock"),
      input({
        ...written,
        id: "stop",
        kind: "user.stop",
        threadId: null,
        taskId: null,
        cancelQueued: false,
      }),
      input({ ...written, id: "compact", kind: "user.compact" }),
    ]);
    expect(
      items.map((item) => item.type === "system_notice" && [item.level, item.message]),
    ).toEqual([
      ["info", "The previous turn was interrupted; the agent was asked to continue it."],
      [
        "warning",
        "The sandbox woke from an older snapshot; changes made after that snapshot are gone.",
      ],
      [
        "warning",
        "The sandbox was recreated; the workspace is new and the earlier conversation is gone.",
      ],
      ["warning", "The earlier conversation could not be restored; the agent starts over."],
      ["info", "The agent's template has a new version; the agent was told."],
      ["info", "Changes the agent made to itself are not in effect yet; the agent was reminded."],
      [
        "warning",
        "A change the agent made to itself did not start; the agent was asked to fix it.",
      ],
      ["warning", "An inbox function of the agent failed; the agent was asked to fix it."],
      ["warning", "What Paddock wrote."],
    ]);
  });

  it("identifies the viewer by actor id across the same cached turn and a fresh history page", () => {
    const actors: Actor[] = [
      { kind: "user", id: "a", name: "Sam" },
      { kind: "user", id: "ab", name: "Sam@example.org" },
      { kind: "user", id: "unnamed", name: " " },
      { kind: "user", id: null, name: null },
      { kind: "service", id: "a", name: null },
      { kind: "agent", id: "a", name: "Sam" },
    ];
    const history = [turnOf(actors.map((actor, index) => ({ ...sentInput(`m${index}`), actor })))];
    const project = () =>
      rows(history).map((item) => {
        if (item.type !== "user_message") throw new Error("Expected a user message");
        return { ...item, role: "user" };
      });
    const messages = project();
    const names = (viewer: string | null, page = messages) =>
      page.map((message) => {
        const { attribution, authorName } = resolveUserMessagePresentation(message, viewer);
        return authorName ?? attribution;
      });
    expect(names("a")).toEqual([null, "Sam", "unnamed", "User message", "User message", "agent"]);
    expect(names("ab")).toEqual(["Sam", null, "unnamed", "User message", "User message", "agent"]);
    expect(names(null).slice(0, 4)).toEqual(["Sam", "Sam", "unnamed", "User message"]);
    expect(names("a", project())).toEqual(names("a"));
  });

  it("names a guest as the author of the guest's message", () => {
    const guest: Item = {
      ...sentInput("msg_guest"),
      actor: { kind: "user", id: "guest_0123abcd", name: "Ada" },
    };
    const [item] = rows([{ kind: "item", item: guest }]);
    expect(item).toMatchObject({
      type: "user_message",
      context: { guest: { guestMessageId: "msg_guest", name: "Ada" } },
    });
    expect(item?.type === "user_message" && item.context?.guest?.text).toBe(
      item?.type === "user_message" ? item.text : "",
    );
    const [owner] = rows([{ kind: "item", item: recordedInput }]);
    expect(owner?.type === "user_message" && owner.context?.guest).toBeUndefined();
  });

  it("says who started and who stopped a turn and why it ended", () => {
    const task = recordedClaudeSession.tasks[0]!;
    const items = rows(
      [
        turnOf([textItem("woke")], {
          id: "trn_bg",
          origin: "harness",
          triggers: [{ kind: "task", id: task.id, outcome: "completed" }],
        }),
        turnOf([textItem("on its own")], { id: "trn_self", origin: "system" }),
        turnOf([textItem("stopped")], {
          id: "trn_stop",
          state: "stopped",
          stoppedBy: { kind: "user", id: "user_1", name: "Wen" },
        }),
        turnOf([textItem("killed")], {
          id: "trn_kill",
          state: "killed",
          reason: "daemon_restart",
        } as Partial<TurnHead>),
        turnOf([textItem("asked")], {
          id: "trn_asleep",
          state: "unknown",
          reason: "sandbox_asleep",
          endedAt: null,
        } as Partial<TurnHead>),
      ],
      { tasks: new Map([[task.id, task]]) },
    );
    expect(items.filter((item) => item.type !== "assistant_message")).toMatchObject([
      {
        type: "notification",
        runId: "trn_bg",
        outcome: "completed",
        source: { kind: "command" },
        summary: expect.stringContaining("finished"),
      },
      { type: "system_notice", runId: "trn_self", message: expect.stringContaining("Paddock") },
      { type: "run_interrupt_result", runId: "trn_stop", message: "Stopped by Wen." },
      {
        type: "system_notice",
        runId: "trn_kill",
        message: expect.stringContaining("restarted"),
        level: "warning",
      },
      {
        type: "system_notice",
        runId: "trn_asleep",
        message: "Paused: the sandbox is asleep.",
        level: "info",
      },
    ]);
    expect(rows([turnOf([textItem("plain")])]).map((item) => item.type)).toEqual([
      "assistant_message",
    ]);
  });

  const marker = <Type extends KnownMarker["type"]>(
    type: Type,
    data: Extract<KnownMarker, { type: Type }>["data"],
  ): PaddockTimelineNode => ({
    kind: "marker",
    marker: { id: `evt_${type}`, turnId: null, at, position: null, type, data } as Marker,
  });
  const notices = (nodes: PaddockTimelineNode[]) =>
    rows(nodes, { cwd: "/home/user/workspace/app" }).map((item) =>
      item.type === "system_notice"
        ? [item.message, item.level, item.routine ?? null]
        : [item.type, null, null],
    );

  it("says who changed the agent and what changed in the session, and leaves the rest out", () => {
    const commit = (kind: AgentCommitAcceptedData["author"]["kind"], message: string) =>
      marker("agent.commit.accepted", {
        commit: "c2",
        message,
        author: { kind, sessionId: null },
        files: ["paddock.yaml"],
      });
    const { config } = recordedClaudeSession;
    const applied = { commit: "c2", config, had: { effort: "low" } };
    const layer = (edit: Partial<LayerConfig>): LayerConfig => ({
      ...config,
      model: null,
      effort: null,
      env: {},
      mcpServers: [],
      plugins: [],
      skills: [],
      ...edit,
    });
    expect(
      notices([
        commit("agent", "Answer in French\n\nThe owner asked for it."),
        commit("developer", "Set the model"),
        commit("paddock", "Restore the last version that started"),
        marker("agent.commit.rolled_back", {
          commit: "c3",
          from: "c2",
          error: { type: "harness_failed", message: "no such model", httpStatus: null },
        }),
        marker("session.config.applied", { ...applied, refused: {} }),
        marker("session.config.applied", { ...applied, refused: { effort: "unsupported" } }),
        marker("session.config.updated", {
          from: layer({ model: "a", effort: "low" }),
          to: layer({ model: "b", env: { TOKEN: "secret" } }),
        }),
        marker("session.config.updated", { from: layer({}), to: layer({}) }),
        marker("agent.metadata.updated", { changes: {} }),
      ]),
    ).toEqual([
      ["The agent changed itself: Answer in French", "info", null],
      ["The agent was changed: Set the model", "info", null],
      ["A change to the agent did not start and was undone: no such model", "warning", null],
      ["Some settings did not apply: effort (unsupported).", "warning", null],
      ["Session settings changed: model → b, effort → default, env.TOKEN.", "info", null],
    ]);
  });

  it("marks each routine sandbox and runtime notice with its kind and leaves the rest unmarked", () => {
    expect(
      notices([
        marker("agent.sandbox.rebooted", { reason: "cold_boot" }),
        marker("agent.sandbox.rebooted", { reason: "daemon_hung" }),
        marker("agent.sandbox.lost", { message: "not found" }),
        marker("agent.sandbox.recreated", {}),
        marker("agent.sandbox.rolled_back", { snapshotAt: "2026-12-18T09:30:00Z" }),
        marker("agent.sandbox.failed", { reason: "refused", message: "" }),
        marker("agent.sandbox.failed", { reason: "refused", message: "quota" }),
        marker("agent.sandbox.failed", { reason: "daemon_hung", message: "3 reboots" }),
        marker("agent.daemon.upgraded", { from: "0.2.0", to: "0.2.1" }),
      ]),
    ).toEqual([
      ["The sandbox restarted.", "info", "sandbox_restart"],
      ["The sandbox restarted because the agent's runtime stopped responding.", "warning", null],
      ["This thread's workspace sandbox was deleted: /home/user/workspace/app", "error", null],
      ["The sandbox was recreated; the workspace is new and empty.", "warning", null],
      ["The sandbox was rolled back to its snapshot of 2026-12-18T09:30:00Z.", "warning", null],
      ["The sandbox could not start.", "error", null],
      ["The sandbox could not start: quota", "error", null],
      [
        "The sandbox was stopped because the agent's runtime stopped responding and restarts did not help. Send a message to try again.",
        "error",
        null,
      ],
      ["The agent's runtime was upgraded from 0.2.0 to 0.2.1.", "info", "runtime_upgrade"],
    ]);
  });

  it("folds consecutive retries into one row with their count", () => {
    const retry = (id: string, attempt: number | null = null) =>
      errorItem(id, { retrying: true, attempt });
    const recovered = rows([turnOf([retry("e1"), retry("e2"), retry("e3"), textItem("ok")])]);
    expect(recovered).toHaveLength(2);
    expect(recovered[0]).toMatchObject({
      id: "e1",
      type: "error",
      status: "completed",
      retry: { attempt: 3, maxAttempts: null, retryDelayMs: null },
    });
    const failed = rows([
      turnOf([retry("e1", 1), retry("e2", 2), errorItem("e3")], {
        state: "failed",
        reason: "rate_limited",
      } as Partial<TurnHead>),
    ]);
    expect(failed).toMatchObject([
      { id: "e1", type: "error", status: "failed", failure: { class: "usage_limit" } },
    ]);
    const retrying = [retry("e1", 1), retry("e2", 2)];
    const running = { id: "e1", status: "running", retry: { attempt: 2 } };
    expect(rows([turnOf(retrying, { state: "running", endedAt: null })])).toMatchObject([running]);
    expect(
      rows([
        turnOf(retrying, {
          state: "unknown",
          reason: "daemon_unreachable",
          endedAt: null,
        } as Partial<TurnHead>),
      ]),
    ).toMatchObject([running, { type: "system_notice", level: "info" }]);
  });

  it("titles a Paddock error by its type and HTTP status, never by its text", () => {
    const title = (type: string, httpStatus: number | null = null) =>
      paddockErrorTitle({ type, httpStatus });
    expect([
      title("model_unavailable", 503),
      title("model_unavailable"),
      title("rate_limited", 429),
      title("auth_failed", 401),
      title("context_too_long", 413),
      title("harness_failed"),
      title("server_error", 500),
    ]).toEqual([
      "Model service temporarily unavailable (503)",
      "Model service temporarily unavailable",
      "Usage limit reached (429)",
      "The model provider rejected the credentials (401)",
      "Conversation too long for the model (413)",
      "Agent failed",
      "Model request failed: server_error (500)",
    ]);
  });

  it("keeps one row for a failed turn's retries, retrying, then recovered or failed", () => {
    const raw =
      'API Error: 503 {"error":{"message":"No available accounts","type":"api_error"},"type":"error"}';
    const type = "model_unavailable";
    const retry = (id: string, attempt: number) =>
      errorItem(id, {
        type,
        message: "No available accounts",
        retrying: true,
        attempt,
        httpStatus: 503,
      });
    const retries = [retry("e1", 1), retry("e2", 2)];
    const ended = { type, message: raw, httpStatus: null } as const;
    const final = errorItem("e3", ended);
    const running = { state: "running", endedAt: null } as Partial<TurnHead>;
    expect(rows([turnOf(retries, running)])).toMatchObject([
      {
        id: "e1",
        status: "running",
        title: "Model service temporarily unavailable (503)",
        retry: { attempt: 2 },
        failure: { message: "No available accounts" },
      },
    ]);
    expect(rows([turnOf([...retries, textItem("ok")])])).toMatchObject([
      { id: "e1", status: "completed", retry: { attempt: 2 } },
      { type: "assistant_message" },
    ]);
    const failed = rows([
      turnOf([...retries, final, textItem(raw)], {
        state: "failed",
        reason: type,
        error: ended,
      } as Partial<TurnHead>),
    ]);
    expect(failed).toMatchObject([
      {
        id: "e1",
        type: "error",
        status: "failed",
        title: "Model service temporarily unavailable (503)",
        failure: { class: "provider_error", message: raw, code: "model_unavailable" },
      },
      { type: "assistant_message", text: raw },
    ]);
    expect(
      rows([turnOf([final], { state: "failed", error: ended } as Partial<TurnHead>)]),
    ).toMatchObject([
      { id: "e3", status: "failed", title: "Model service temporarily unavailable" },
    ]);
  });

  it("names the run a usage limit stopped, for the banner", () => {
    const nodes = [
      turnOf([errorItem("e_limit", { message: "Usage limit" })], {
        state: "failed",
        reason: "rate_limited",
      } as Partial<TurnHead>),
    ];
    const projected = paddockVisibleTurnItems({
      sessionId: recordedClaudeSession.id,
      harness: recordedClaudeSession.harness,
      nodes,
      threads: new Map(),
      tasks: new Map(),
    });
    expect(paddockUsageLimitRun(nodes, projected)).toMatchObject({ runId: head.id });
    const fine = [turnOf([textItem("done")])];
    expect(
      paddockUsageLimitRun(
        fine,
        paddockVisibleTurnItems({
          sessionId: recordedClaudeSession.id,
          harness: recordedClaudeSession.harness,
          nodes: fine,
          threads: new Map(),
          tasks: new Map(),
        }),
      ),
    ).toBeNull();
  });

  it("names MCP tool calls by their tool and server", () => {
    const call = toolCall(
      "mcp_1",
      { tool: "other", rawName: "mcp__linear_server__create_issue", input: {} },
      { state: "done" },
    );
    expect(rows([{ kind: "item", item: call }])[0]).toMatchObject({
      type: "dynamic_tool",
      title: "create issue",
      toolSource: { key: "mcp:linear_server", name: "linear server", kind: "integration" },
    });
  });

  it("shows a running command's live output until its result replaces it", () => {
    const call = { tool: "shell", rawName: "exec_command", input: { command: "make test" } };
    const running = toolCall("sh_1", call, { progress: "ok 1\nok 2\n" });
    expect(rows([{ kind: "item", item: running }])[0]).toMatchObject({
      type: "command_execution",
      status: "running",
      output: "ok 1\nok 2\n",
    });
    const done = toolCall("sh_1", call, {
      state: "done",
      result: {
        message: {
          ...written,
          id: "msg_1",
          kind: "assistant.tool_result",
          tool: "shell",
          output: "ok 1\nok 2\nok 3\n",
          isError: false,
        },
        at,
      },
    });
    expect(rows([{ kind: "item", item: done }])[0]).toMatchObject({
      status: "completed",
      output: "ok 1\nok 2\nok 3\n",
    });
  });

  const subagentCall = recordedItems("assistant.tool_call").find(
    (item) => item.message.tool === "subagent",
  )!;

  it("opens a subagent's thread, falls back to its call's output, and reads its facts", () => {
    const child = {
      ...recordedClaudeSession.threads[1]!,
      model: "gpt-5-mini",
      state: "killed",
      reason: "daemon_restart",
      endedAt: at,
    } as Thread;
    const { result: _result, ...unanswered } = subagentCall;
    const spawn = (model: string): Item => ({
      ...unanswered,
      message: {
        ...subagentCall.message,
        input: { ...(subagentCall.message.input as object), model },
      },
    });
    const input: PaddockTimelineInput = {
      sessionId: recordedClaudeSession.id,
      harness: recordedClaudeSession.harness,
      nodes: [{ kind: "item", item: spawn("gpt-5") }],
      threads: new Map([[child.id, child]]),
      tasks: new Map(),
    };
    const [row] = paddockVisibleTurnItems(input);
    expect(row!.item).toMatchObject({
      type: "subagent",
      childThreadId: `${recordedClaudeSession.id}~${child.id}`,
      status: "interrupted",
      result: expect.stringContaining("restarted"),
    });
    expect(paddockSubagentFacts(input).get(child.id)).toEqual({
      agentType: "general-purpose",
      model: "gpt-5-mini",
      requestedModel: "gpt-5",
    });
    const aliased = { ...child, model: "claude-sonnet-4-5" } as Thread;
    expect(
      paddockSubagentFacts({
        ...input,
        nodes: [{ kind: "item", item: spawn("sonnet") }],
        threads: new Map([[child.id, aliased]]),
      }).get(child.id)?.requestedModel,
    ).toBeNull();
    const [answered] = paddockVisibleTurnItems({
      ...input,
      nodes: [{ kind: "item", item: subagentCall }],
      threads: new Map([[child.id, { ...child, state: "idle", reason: null } as Thread]]),
    });
    expect(answered!.item).toMatchObject({
      type: "subagent",
      result: "42",
    });
  });

  it("never shows a background subagent's launch receipt as its result", () => {
    const launched = subagentCall.result!;
    const receipt: Item = {
      ...subagentCall,
      state: "done",
      progress: "Running sleep 240",
      result: {
        ...launched,
        message: {
          ...launched.message,
          output: "Async agent launched successfully.\nagentId: a1 (use SendMessage)",
        },
      },
    };
    const child = {
      ...recordedClaudeSession.threads[1]!,
      background: true,
      state: "running",
      reason: null,
      result: null,
      endedAt: null,
    } as Thread;
    const input: PaddockTimelineInput = {
      sessionId: recordedClaudeSession.id,
      harness: recordedClaudeSession.harness,
      nodes: [{ kind: "item", item: receipt }],
      threads: new Map([[child.id, child]]),
      tasks: new Map(),
    };
    const [running] = paddockVisibleTurnItems(input);
    expect(running!.item).toMatchObject({
      type: "subagent",
      status: "running",
      progress: "Running sleep 240",
      result: null,
    });
    const [ended] = paddockVisibleTurnItems({
      ...input,
      threads: new Map([[child.id, { ...child, state: "completed", endedAt: at } as Thread]]),
    });
    expect(ended!.item).toMatchObject({ type: "subagent", status: "completed", result: null });
    const [reported] = paddockVisibleTurnItems({
      ...input,
      threads: new Map([
        [child.id, { ...child, state: "completed", endedAt: at, result: "Slept." } as Thread],
      ]),
    });
    expect(reported!.item).toMatchObject({ type: "subagent", result: "Slept." });
  });

  it("publishes markers through the sink and lists every input's attachments", async () => {
    const view = (entries: Entry[]): PaddockTimelineView => ({
      session: null,
      threadId: "main",
      entries,
      threads: new Map(),
      tasks: [],
      openTurnId: null,
      loading: false,
      hasMore: false,
      loadingMore: false,
      error: null,
      loadMore: async () => {},
      resolve: mFallback,
      locale: "en",
    });
    const sink = new PaddockTimelineSink();
    const marker = {
      id: "evt_1",
      turnId: null,
      at,
      position: "1",
      type: "agent.daemon.upgraded",
      data: { from: "a", to: "b" },
    } satisfies Marker;
    sink.setView(view([{ kind: "marker", id: "evt_1" }]));
    expect(sink.snapshot().nodes).toEqual([]);
    sink.setMarker("evt_1", marker);
    expect(sink.snapshot().nodes).toEqual([{ kind: "marker", marker }]);
    const nodes = inputOf(recordedClaudeSession).nodes;
    expect(paddockTimelineAttachmentRefs([...nodes, { kind: "marker", marker }])).toEqual([]);
    const sent = sentInput("msg_f", { attachments: [attachment("a.txt", "text/plain")] });
    expect(paddockTimelineAttachmentRefs([turnOf([sent])])).toEqual([
      { id: "msg_f-0", messageId: "msg_f", name: "a.txt", mediaType: "text/plain" },
    ]);
  });
});

describe("paddockQueuedInputs", () => {
  const input = (id: string, edit: Parameters<typeof sentInput>[2]): PaddockInputItem =>
    sentInput(id, {}, edit);
  const compactRequest = (edit: Parameters<typeof sentInput>[2]): PaddockInputItem => ({
    ...input("compact", edit),
    message: { ...written, id: "compact", kind: "user.compact" },
  });
  const held = (queuedDuringTurn?: string) => ({
    state: "queued" as const,
    turnId: null,
    ...(queuedDuringTurn === undefined ? {} : { queuedDuringTurn }),
  });
  const queued = (id: string, queuedDuringTurn?: string): PaddockTimelineNode => ({
    kind: "item",
    item: input(id, held(queuedDuringTurn)),
  });
  const openTurn = (id: string, first?: PaddockInputItem): PaddockTimelineNode => ({
    kind: "turn",
    turn: { ...recordedTurn, id, state: "running", endedAt: null } as TurnHead,
    entries: first === undefined ? [] : [{ kind: "item", item: first }],
  });
  const endedTurn: PaddockTimelineNode = {
    kind: "turn",
    turn: { ...recordedTurn, id: "turn_done" } as TurnHead,
    entries: [],
  };
  const deliveries = (view: Parameters<typeof paddockQueuedInputs>[0]) =>
    paddockQueuedInputs(view).map(({ input, delivery }) => [input.id, delivery]);

  it("tells a steer the running turn still reads from an input the next turn takes", () => {
    expect(
      deliveries({
        nodes: [
          openTurn("turn_running"),
          queued("steered", "turn_running"),
          queued("from an ended turn", "turn_ended"),
          { kind: "item", item: input("taken", { state: "accepted", turnId: "turn_running" }) },
        ],
        openTurnId: "turn_running",
      }),
    ).toEqual([
      ["steered", "steer"],
      ["from an ended turn", "next_turn"],
    ]);
  });

  it("never lists what Paddock tells the agent as a message that waits", () => {
    const told: PaddockInputItem = {
      ...input("told", held("turn_running")),
      message: {
        ...written,
        id: "told",
        kind: "system",
        text: "A new version",
        reason: "template_available",
      },
    };
    expect(
      deliveries({
        nodes: [openTurn("turn_running"), { kind: "item", item: told }],
        openTurnId: "turn_running",
      }),
    ).toEqual([]);
  });

  it("leaves out an input sent while the thread was idle, which the next turn takes at once", () => {
    expect(deliveries({ nodes: [endedTurn, queued("idle")], openTurnId: null })).toEqual([]);
    expect(
      deliveries({
        nodes: [endedTurn, openTurn("turn_new"), queued("idle")],
        openTurnId: "turn_new",
      }),
    ).toEqual([]);
  });

  it("leaves an input queued during a compact turn to the next turn", () => {
    const compact = compactRequest({ state: "accepted", turnId: "turn_compact" });
    expect(
      deliveries({
        nodes: [openTurn("turn_compact", compact), queued("held", "turn_compact")],
        openTurnId: "turn_compact",
      }),
    ).toEqual([["held", "next_turn"]]);
  });

  it("holds an input sent while idle behind a compact request until the compact turn ends", () => {
    expect(
      deliveries({
        nodes: [endedTurn, { kind: "item", item: compactRequest(held()) }, queued("behind")],
        openTurnId: null,
      }),
    ).toEqual([["behind", "next_turn"]]);
    expect(
      deliveries({
        nodes: [
          endedTurn,
          openTurn("turn_compact", compactRequest({ state: "accepted", turnId: "turn_compact" })),
          queued("behind"),
        ],
        openTurnId: "turn_compact",
      }),
    ).toEqual([["behind", "next_turn"]]);
  });

  it("waits for the next turn once the turn it was steered into ends", () => {
    expect(deliveries({ nodes: [queued("late", "turn_done")], openTurnId: null })).toEqual([
      ["late", "next_turn"],
    ]);
  });

  describe("a message sent to an idle session, frame by frame", () => {
    const previous = inputOf(recordedClaudeSession).nodes[0]!;
    const base = inputOf({ ...recordedClaudeSession, turns: [] });
    const message = (edit: Parameters<typeof sentInput>[2]) =>
      sentInput("msg_idle", { text: "hello" }, edit);
    const frame = (nodes: PaddockTimelineNode[], openTurnId: string | null) => ({
      nodes,
      openTurnId,
    });
    const queuedMessage = message(held());

    it("stays a sent message at the end of the timeline from queued to accepted", () => {
      const cache = paddockTimelineCache();
      const frames = [
        frame([previous, { kind: "item", item: queuedMessage }], null),
        frame([previous, openTurn("turn_new"), { kind: "item", item: queuedMessage }], "turn_new"),
        frame(
          [previous, openTurn("turn_new", message({ state: "accepted", turnId: "turn_new" }))],
          "turn_new",
        ),
      ];
      const shown = frames.map((view) => {
        expect(paddockQueuedInputs(view)).toEqual([]);
        const rows = paddockVisibleTurnItems({ ...base, nodes: view.nodes }, cache);
        const mine = rows.filter((row) => row.item.id === "msg_idle");
        expect(mine).toHaveLength(1);
        expect(rows.at(-1)).toBe(mine[0]);
        return mine[0]!.item;
      });
      expect(shown).toMatchObject([
        { type: "user_message", text: "hello", inputIntent: "turn_start", runId: null },
        { type: "user_message", text: "hello", inputIntent: "turn_start", runId: null },
        { type: "user_message", text: "hello", inputIntent: "turn_start", runId: "turn_new" },
      ]);
    });

    it("is a queued turn while a compact request is ahead of it, and sent once that turn ends", () => {
      const cache = paddockTimelineCache();
      const accepted = compactRequest({ state: "accepted", turnId: "turn_compact" });
      const compactTurn = openTurn("turn_compact", accepted);
      const ended: PaddockTimelineNode = {
        kind: "turn",
        turn: { ...recordedTurn, id: "turn_compact" } as TurnHead,
        entries: [{ kind: "item", item: accepted }],
      };
      const frames = [
        frame(
          [
            previous,
            { kind: "item", item: compactRequest(held()) },
            { kind: "item", item: queuedMessage },
          ],
          null,
        ),
        frame([previous, compactTurn, { kind: "item", item: queuedMessage }], "turn_compact"),
        frame([previous, ended, { kind: "item", item: queuedMessage }], null),
      ];
      expect(
        frames.map((view) => [
          paddockQueuedInputs(view).map(({ input }) => input.id),
          paddockVisibleTurnItems({ ...base, nodes: view.nodes }, cache).find(
            (row) => row.item.id === "msg_idle",
          )?.item,
        ]),
      ).toMatchObject([
        [["msg_idle"], { type: "user_message", inputIntent: "queued_turn" }],
        [["msg_idle"], { type: "user_message", inputIntent: "queued_turn" }],
        [[], { type: "user_message", inputIntent: "turn_start" }],
      ]);
    });
  });

  it("says why Send now, Edit and Remove do nothing for an input Paddock holds", () => {
    expect(paddockQueuedInputBlockedReasons("steer")).toEqual({
      sendNow:
        "Already sent into the current turn. The agent reads it after the running command finishes.",
      change: "Already sent, so it can't be edited or removed.",
    });
    expect(paddockQueuedInputBlockedReasons("next_turn").sendNow).toBe(
      "Already sent. The agent reads it when its next turn starts.",
    );
  });
});

describe("paddockSendFailureMessage", () => {
  it("names the deleted workspace when the sandbox is lost and keeps other messages", () => {
    expect(
      paddockSendFailureMessage(
        { message: "the sandbox is lost; recreate it first", reason: "sandbox_lost" },
        "/home/user/workspace",
      ),
    ).toBe("This thread's workspace sandbox was deleted: /home/user/workspace");
    expect(paddockSendFailureMessage({ message: "offline" }, "/w")).toBe("offline");
    expect(paddockSendFailureMessage(null, "/w")).toBeNull();
  });
});

describe("paddockVisibleTurnItems edge cases", () => {
  const { items: _items, ...head } = recordedTurn;
  const retry = (id: string) => errorItem(id, { retrying: true });
  const turn = (id: string, items: Item[], edit: Partial<TurnHead> = {}): PaddockTimelineNode => ({
    kind: "turn",
    turn: { ...head, id, ...edit } as TurnHead,
    entries: items.map((item) => ({ kind: "item", item })),
  });
  const rows = (nodes: PaddockTimelineNode[], extra: Partial<PaddockTimelineInput> = {}) =>
    paddockVisibleTurnItems({
      sessionId: recordedClaudeSession.id,
      harness: recordedClaudeSession.harness,
      nodes,
      threads: new Map(),
      tasks: new Map(),
      ...extra,
    });

  it("keeps retries in one row across text a retry superseded", () => {
    const items = rows([
      turn("t1", [
        retry("e1"),
        textItem("partial", { state: "superseded" }),
        retry("e2"),
        textItem("answer"),
      ]),
    ]).map((row) => row.item);
    expect(items).toMatchObject([
      { id: "e1", type: "error", status: "completed", retry: { attempt: 2 } },
      { type: "assistant_message" },
    ]);
  });

  it("settles retries where nonempty plan snapshots arrive, even when the list is later cleared", () => {
    const step: PlanItem = { text: "Inspect", status: "pending" };
    const running = { state: "running", endedAt: null } as const;
    const entries = [
      retry("a"),
      planSnapshot("first", step),
      retry("b"),
      planSnapshot("next", step),
    ];
    expect(rows([turn(head.id, entries, running)]).map(({ item }) => item)).toMatchObject([
      { id: "a", status: "completed" },
      { id: "first", type: "todo_list" },
      { id: "b", status: "completed" },
    ]);
    expect(
      rows([turn(head.id, [...entries, retry("c"), planSnapshot("clear")], running)]).map(
        ({ item }) => item,
      ),
    ).toMatchObject([
      { id: "a", status: "completed" },
      { id: "b", status: "completed" },
      { id: "c", status: "running" },
    ]);
  });

  it("still says why a turn ended after a recovered retry", () => {
    const items = rows([
      turn("t1", [retry("e1"), textItem("ok")], {
        state: "killed",
        reason: "daemon_crash",
      } as Partial<TurnHead>),
    ]).map((row) => row.item);
    expect(items.at(-1)).toMatchObject({
      type: "system_notice",
      message: "Stopped: the agent's runtime crashed.",
    });
  });

  it("settles each turn's retries in that turn", () => {
    const items = rows([
      turn("t1", [retry("e1")], { state: "stopped" }),
      turn("t2", [retry("e2")], { state: "running", endedAt: null }),
    ]).map((row) => row.item);
    expect(items.filter((item) => item.type === "error")).toMatchObject([
      { id: "e1", runId: "t1", status: "interrupted" },
      { id: "e2", runId: "t2", status: "running" },
    ]);
  });

  it("rebuilds a cached reply when its turn settles and its phase changes", () => {
    const cache = paddockTimelineCache();
    const reply = textItem("answer");
    const running = rows([turn("t1", [reply], { state: "running", endedAt: null })], {});
    const first = paddockVisibleTurnItems(
      {
        sessionId: recordedClaudeSession.id,
        harness: recordedClaudeSession.harness,
        nodes: [turn("t1", [reply], { state: "running", endedAt: null })],
        threads: new Map(),
        tasks: new Map(),
      },
      cache,
    );
    const settled = paddockVisibleTurnItems(
      {
        sessionId: recordedClaudeSession.id,
        harness: recordedClaudeSession.harness,
        nodes: [turn("t1", [reply])],
        threads: new Map(),
        tasks: new Map(),
      },
      cache,
    );
    expect(running[0]!.item).not.toHaveProperty("phase");
    expect(settled[0]).not.toBe(first[0]);
    expect(settled[0]!.item).toMatchObject({ phase: "final_answer" });
  });

  it("names an unnamed guest who stopped a turn and a trigger whose task is gone", () => {
    const items = rows([
      turn("t1", [textItem("a")], {
        state: "stopped",
        stoppedBy: { kind: "user", id: "guest_abc", name: null },
      }),
      turn("t2", [textItem("b")], {
        origin: "harness",
        triggers: [{ kind: "task", id: "gone", outcome: "failed" }],
      }),
    ]).map((row) => row.item);
    expect(items).toMatchObject([
      { type: "assistant_message" },
      { type: "run_interrupt_result", message: "Stopped by a guest." },
      { type: "notification", outcome: "failed", source: { kind: "background_task" } },
      { type: "assistant_message" },
    ]);
  });

  describe("with a cache", () => {
    const build = (
      cache: PaddockTimelineCache,
      nodes: PaddockTimelineNode[],
      extra: Partial<PaddockTimelineInput> = {},
    ) =>
      paddockVisibleTurnItems(
        {
          sessionId: recordedClaudeSession.id,
          harness: recordedClaudeSession.harness,
          nodes,
          threads: new Map(),
          tasks: new Map(),
          ...extra,
        },
        cache,
      );

    it("updates the cached checklist in place across a reply even when its summary is unchanged", () => {
      const cache = paddockTimelineCache();
      const inspect: PlanItem = { text: "Inspect", status: "in_progress" };
      const first = planSnapshot("first", inspect, { text: "Remove", status: "pending" });
      const reply = textItem("Checking", { phase: "commentary" });
      const latest = planSnapshot("latest", inspect, { text: "Verify", status: "pending" });
      const project = (...updates: Item[]) =>
        build(cache, [
          turn(head.id, [first, reply, ...updates], { state: "running", endedAt: null }),
        ]);
      const before = project();
      const after = project(latest);
      expect(after).toHaveLength(2);
      expect(after[0]).not.toBe(before[0]);
      expect(after[0]!.item).toMatchObject({
        id: first.id,
        planId: first.id,
        steps: [
          { text: "Inspect", status: "running" },
          { text: "Verify", status: "pending" },
        ],
      });
      expect(after[1]).toBe(before[1]);
      expect(project(latest)[0]).toBe(after[0]);
      expect(project(latest, planSnapshot("clear")).map((row) => row.item.id)).toEqual([reply.id]);
    });

    it("rewrites a retry row as its retries settle and keeps it while they do not", () => {
      const cache = paddockTimelineCache();
      const [e1, e2, reply] = [retry("e1"), retry("e2"), textItem("answer")];
      const running = { ...head, id: "t1", state: "running", endedAt: null } as TurnHead;
      const node = (items: Item[], state: TurnHead = running): PaddockTimelineNode => ({
        kind: "turn",
        turn: state,
        entries: items.map((item) => ({ kind: "item", item })),
      });
      const retrying = build(cache, [node([e1, e2])]);
      expect(retrying[0]!.item).toMatchObject({ status: "running", retry: { attempt: 2 } });
      expect(build(cache, [node([e1, e2])])[0]).toBe(retrying[0]);
      const recovered = build(cache, [node([e1, e2, reply])]);
      expect(recovered[0]).not.toBe(retrying[0]);
      expect(recovered[0]!.item).toMatchObject({ status: "completed" });
      expect(build(cache, [node([e1, e2, reply])])[0]).toBe(recovered[0]);
      const stopped = { ...running, state: "stopped", endedAt: running.startedAt } as TurnHead;
      expect(build(cache, [node([e1, e2], stopped)])[0]!.item).toMatchObject({
        status: "interrupted",
      });
    });

    it("does not infer who started the next turn from a steer accepted before Stop", () => {
      const cache = paddockTimelineCache();
      const stopped = turn(
        "t1",
        [{ ...recordedInput, state: "accepted", turnId: "t1", queuedDuringTurn: "t1" }],
        {
          state: "stopped",
          stoppedBy: { kind: "user", id: "user_1", name: "Wen" },
        },
      );
      const next = turn("t2", [], {
        origin: "harness",
        triggers: null,
        state: "running",
        endedAt: null,
      });
      build(cache, [stopped]);
      const expected = [
        { type: "user_message", status: "completed", inputIntent: "steer" },
        { type: "run_interrupt_result", runId: "t1", message: "Stopped by Wen." },
        { type: "system_notice", runId: "t2", message: "A new turn started." },
      ];
      expect(build(cache, [stopped, next]).map((row) => row.item)).toMatchObject(expected);
      const history = [
        stopped,
        turn("t2", [textItem("reply")], { origin: "harness", triggers: [] }),
      ];
      expect(rows(history).map((row) => row.item)).toMatchObject([
        ...expected,
        { type: "assistant_message" },
      ]);
    });

    it("rebuilds a harness turn's notice when a thread or task it names changes", () => {
      const cache = paddockTimelineCache();
      const thread = { ...recordedClaudeSession.threads[1]!, description: "Scan" } as Thread;
      const task = recordedClaudeSession.tasks[0]!;
      const woke = turn("t1", [textItem("woke")], {
        origin: "harness",
        triggers: [
          { kind: "thread", id: thread.id, outcome: "completed" },
          { kind: "task", id: task.id, outcome: "completed" },
        ],
      });
      const threads = new Map([[thread.id, thread]]);
      const tasks = new Map([[task.id, task]]);
      const [notice] = build(cache, [woke], { threads, tasks });
      expect(notice!.item).toMatchObject({ type: "notification" });
      expect(build(cache, [woke], { threads, tasks })[0]).toBe(notice);
      const renamed = new Map([[thread.id, { ...thread, description: "Search" } as Thread]]);
      expect(build(cache, [woke], { threads: renamed, tasks })[0]).not.toBe(notice);
      const ended = new Map([[task.id, { ...task, exitCode: 1 } as Task]]);
      expect(build(cache, [woke], { threads: renamed, tasks: ended })[0]).not.toBe(
        build(cache, [woke], { threads: renamed, tasks })[0],
      );
    });

    const spawn = (id: string) =>
      toolCall(id, { tool: "subagent", rawName: "Task", input: {} }, { spawnedThreadId: "child" });

    it("drops a thread row once a tool call names its thread, though it was cached", () => {
      const cache = paddockTimelineCache();
      const thread = { ...recordedClaudeSession.threads[1]!, id: "child" } as Thread;
      const threadRef = childThread("r_1");
      const threads = new Map([[thread.id, thread]]);
      const alone = build(cache, [{ kind: "item", item: threadRef }], { threads });
      expect(alone.map((row) => row.item.id)).toEqual(["r_1"]);
      const spawned = build(
        cache,
        [
          { kind: "item", item: spawn("c_1") },
          { kind: "item", item: threadRef },
        ],
        { threads },
      );
      expect(spawned.map((row) => row.item.id)).toEqual(["c_1"]);
    });

    it("rebuilds a cached turn whose thread row a later turn's tool call comes to name", () => {
      const cache = paddockTimelineCache();
      const thread = { ...recordedClaudeSession.threads[1]!, id: "child" } as Thread;
      const threads = new Map([[thread.id, thread]]);
      const first = turn("t1", [childThread("r_2")]);
      const alone = build(cache, [first], { threads });
      expect(alone.map((row) => row.item.id)).toContain("r_2");
      expect(build(cache, [first], { threads })).toEqual(alone);
      const named = build(cache, [first, turn("t2", [spawn("c_2")])], { threads });
      expect(named.map((row) => row.item.id)).not.toContain("r_2");
      expect(named.map((row) => row.item.id)).toContain("c_2");
    });

    it("keeps a turn's start and end notices apart and each of them while the turn is unchanged", () => {
      const cache = paddockTimelineCache();
      const stopped = turn("t1", [textItem("a")], {
        origin: "system",
        state: "stopped",
        stoppedBy: { kind: "user", id: "user_1", name: "Wen" },
      });
      const first = build(cache, [stopped]);
      expect(first.map((row) => row.item.type)).toEqual([
        "system_notice",
        "assistant_message",
        "run_interrupt_result",
      ]);
      const again = build(cache, [stopped]);
      expect(again).toHaveLength(3);
      again.forEach((row, index) => expect(row).toBe(first[index]));
      expect(first[0]!.item.id).not.toBe(first[2]!.item.id);
    });

    it("starts over for another session", () => {
      const cache = paddockTimelineCache();
      const nodes = [turn("t1", [textItem("a")], { origin: "system" })];
      const [notice] = build(cache, nodes);
      expect(build(cache, nodes)[0]).toBe(notice);
      expect(build(cache, nodes, { sessionId: "ses_other" })[0]).not.toBe(notice);
    });
  });
});

describe("PaddockTimelineSink", () => {
  const { items, ...head } = recordedTurn;
  const session = recordedClaudeSession as unknown as Session;
  const turnEntry = { kind: "turn", id: head.id } as Entry;
  const itemEntries = [...items]
    .sort((a, b) => a.position.localeCompare(b.position))
    .map((item) => ({ kind: "item", id: item.id }) as Entry);
  const loadMore = async () => {};
  const entries = [turnEntry];
  const threads = new Map<string, Thread>();
  const view = (edit: Partial<PaddockTimelineView> = {}): PaddockTimelineView => ({
    session,
    threadId: "main",
    entries,
    threads,
    tasks: recordedClaudeSession.tasks,
    openTurnId: null,
    loading: false,
    hasMore: false,
    loadingMore: false,
    error: null,
    loadMore,
    resolve: mFallback,
    locale: "en",
    ...edit,
  });
  const report = (sink: PaddockTimelineSink) => {
    for (const item of items) sink.setItem(item.id, item);
    sink.setTurn(head.id, head, itemEntries);
  };

  it("shows a view's flags with the rows its sources reported, never before them", () => {
    const sink = new PaddockTimelineSink();
    expect(sink.snapshot()).toMatchObject({ session: null, loading: true, visibleTurnItems: [] });
    report(sink);
    expect(sink.snapshot().loading).toBe(true);
    sink.setView(view({ hasMore: true }));
    const snapshot = sink.snapshot();
    expect(snapshot).toMatchObject({ session, loading: false, hasMore: true });
    expect(snapshot.visibleTurnItems.length).toBeGreaterThan(0);
    expect(snapshot.nodes).toHaveLength(1);
  });

  it("builds no new snapshot for a view of the same values", () => {
    const sink = new PaddockTimelineSink();
    report(sink);
    sink.setView(view());
    const snapshot = sink.snapshot();
    sink.setView(view());
    expect(sink.snapshot()).toBe(snapshot);
    sink.setView(view({ loadingMore: true }));
    expect(sink.snapshot()).not.toBe(snapshot);
    expect(sink.snapshot().visibleTurnItems).toEqual(snapshot.visibleTurnItems);
    sink.setView(view({ loadingMore: true }));
    expect(
      sink.snapshot().visibleTurnItems.every((row, i) => row === snapshot.visibleTurnItems[i]),
    ).toBe(true);
  });

  it("keeps its rows for new messages of the same language, and rebuilds them for another", () => {
    const sink = new PaddockTimelineSink();
    report(sink);
    sink.setView(view());
    const snapshot = sink.snapshot();
    sink.setView(view({ resolve: (message) => mFallback(message) }));
    expect(sink.snapshot()).toBe(snapshot);
    sink.setView(view({ locale: "fr" }));
    expect(sink.snapshot().visibleTurnItems[0]).not.toBe(snapshot.visibleTurnItems[0]);
  });

  it("times ended turns by their own start and end, as one object until a time changes", () => {
    const sink = new PaddockTimelineSink();
    for (const item of items) sink.setItem(item.id, item);
    sink.setTurn(head.id, { ...head, state: "running", endedAt: null } as TurnHead, itemEntries);
    sink.setView(view({ openTurnId: head.id }));
    expect(sink.snapshot().runWorkMs.size).toBe(0);
    sink.setTurn(head.id, head, itemEntries);
    sink.setView(view());
    const { runWorkMs } = sink.snapshot();
    expect([...runWorkMs]).toEqual([[head.id, 16_150]]);
    sink.setItem(items[0]!.id, { ...items[0]! });
    expect(sink.snapshot().runWorkMs).toBe(runWorkMs);
  });

  it("retires a completion lookup when a loaded launch supplies the thread", async () => {
    const sink = new PaddockTimelineSink();
    const child = { ...recordedClaudeSession.threads[1]!, description: "Live" } as Thread;
    sink.setView(view());
    sink.setTurn(
      head.id,
      {
        ...head,
        origin: "harness",
        triggers: [{ kind: "thread", id: child.id, outcome: "completed" }],
      },
      [],
    );
    const started = Promise.withResolvers<AbortSignal>();
    const late = Promise.withResolvers<Thread>();
    const release = sink.acquireThreadLookup(child.id, "trigger", (_, signal) => {
      started.resolve(signal);
      return late.promise;
    });
    const signal = await started.promise;
    sink.setView(view({ threads: new Map([[child.id, child]]) }));
    expect(signal.aborted).toBe(true);
    const snapshot = sink.snapshot();
    expect(snapshot.visibleTurnItems[0]?.item).toMatchObject({
      summary: 'Subagent "Live" finished',
    });
    late.resolve({ ...child, description: "Stale" });
    await late.promise;
    expect(sink.snapshot()).toBe(snapshot);
    release();
    expect(sink.snapshot().threads.get(child.id)).toBe(child);
  });

  async function launchLookup(sink: PaddockTimelineSink, id: string) {
    const started = Promise.withResolvers<AbortSignal>();
    const result = Promise.withResolvers<Thread>();
    const release = sink.acquireThreadLookup(id, "launch", (_, signal) => {
      started.resolve(signal);
      return result.promise;
    });
    return {
      release,
      signal: await started.promise,
      finish: async (thread: Thread) => {
        result.resolve(thread);
        await result.promise;
      },
    };
  }

  it.each(["running", "unknown"] as const)(
    "does not turn a late %s launch lookup into background work",
    async (state) => {
      const sink = new PaddockTimelineSink();
      sink.setView(view());
      const child = { ...recordedClaudeSession.threads[1]!, state } as Thread;
      const lookup = await launchLookup(sink, child.id);
      await lookup.finish(child);
      expect(sink.snapshot().threads).toBe(threads);
      lookup.release();
    },
  );

  it("keeps a historical launch only until superseded and ignores a lookup after release", async () => {
    const sink = new PaddockTimelineSink();
    sink.setView(view());
    const child = { ...recordedClaudeSession.threads[1]!, state: "completed" } as Thread;
    const first = await launchLookup(sink, child.id);
    await first.finish(child);
    expect(sink.snapshot().threads.get(child.id)).toBe(child);
    const known = new Map([[child.id, { ...child, state: "running" } as Thread]]);
    sink.setView(view({ threads: known }));
    expect(sink.snapshot().threads).toBe(known);
    sink.setView(view());
    expect(sink.snapshot().threads).toBe(threads);
    first.release();
    const second = await launchLookup(sink, child.id);
    second.release();
    expect(second.signal.aborted).toBe(true);
    await second.finish(child);
    expect(sink.snapshot().threads).toBe(threads);
  });

  it("tells its listeners of a batch once", async () => {
    const sink = new PaddockTimelineSink();
    let heard = 0;
    sink.subscribe(() => (heard += 1));
    report(sink);
    sink.setView(view());
    await Promise.resolve();
    expect(heard).toBe(1);
  });
});
