import { describe, expect, it } from "vite-plus/test";

import type {
  InputItem,
  Item,
  LiveContext,
  Marker,
  PlanSnapshotItem,
  QuestionItem,
  Session,
  SessionSnapshot,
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

function withTurn(snapshot: SessionSnapshot, edit: (items: Item[]) => Item[]): SessionSnapshot {
  const [turn] = snapshot.turns;
  return { ...snapshot, turns: [{ ...turn!, items: edit(turn!.items) }] };
}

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
    const snapshot = withTurn(recordedClaudeSession, (entries) =>
      entries.map((entry) =>
        entry.kind === "tool_call" && entry.tool === "file_write" && entry.result
          ? { ...entry, result: { ...entry.result, report } }
          : entry,
      ),
    );
    const change = paddockVisibleTurnItems(inputOf(snapshot)).find(
      (row) => row.item.type === "file_change",
    );
    expect(change?.item).toMatchObject({
      fileName: reportedFile,
      changes: [{ path: reportedFile, operation }],
    });
  });

  it("lists no changed file for a report that names no file, as Pi's edit details", () => {
    const snapshot = withTurn(recordedClaudeSession, (entries) =>
      entries.map((entry) => {
        if (entry.kind !== "tool_call" || entry.tool !== "file_write" || !entry.result) {
          return entry;
        }
        const { messageId, output, isError, at } = entry.result;
        const report = { diff: " 1 alpha", patch: "--- notes.txt", firstChangedLine: 1 };
        return {
          ...entry,
          result: {
            messageId,
            output,
            isError,
            at,
            report,
            modelMessageId: null,
            blockIndex: null,
          },
        };
      }),
    );
    const change = paddockVisibleTurnItems(inputOf(snapshot)).find(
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
    const snapshot = withTurn(recordedClaudeSession, (entries) =>
      entries.map((entry) =>
        entry.kind === "tool_call" && entry.tool === "file_write"
          ? { ...entry, tool: "file_patch" as const, input: { changes } }
          : entry,
      ),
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
    const plans = recordedClaudeSession.turns[0]!.items.filter((item) => item.kind === "plan");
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
          steps: last.entries,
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
      attachments: [{ name: "a.pdf", mediaType: "application/pdf", size: 3 }],
    } as unknown as InputItem);
    expect(ref?.id).toBe("itm-01-abc-0");
    expect(paddockAttachmentMessageId(ref!.id)).toBe("itm-01-abc");
  });
});

describe("paddockVisibleTurnItems while a turn streams", () => {
  const streaming = withTurn(recordedClaudeSession, (items) =>
    items.map((item) =>
      item.kind === "text" ? { ...item, text: "I couldn't", state: "streaming" as const } : item,
    ),
  );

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
      const thinking = withTurn(recordedClaudeSession, (items) =>
        items.map((item) =>
          item.kind === "reasoning" ? { ...item, text, state: "streaming" as const } : item,
        ),
      );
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
    const superseded = withTurn(recordedClaudeSession, (items) =>
      items.map((item) =>
        item.kind === "text" ? { ...item, state: "superseded" as const } : item,
      ),
    );
    const types = paddockVisibleTurnItems(inputOf(superseded)).map((row) => row.item.type);
    expect(types).not.toContain("assistant_message");
  });
});

describe("paddockVisibleTurnItems for items the recording lacks", () => {
  const [turn] = recordedClaudeSession.turns;
  const at = turn!.startedAt;
  const ref = { threadId: "main", turnId: turn!.id, at, position: "0000000090" };

  it("maps a pending question to an input request with Paddock option ids as values", () => {
    const question: Item = {
      ...ref,
      id: "q_1",
      kind: "question",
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
      state: "pending",
      answers: null,
      answeredBy: null,
      answeredAt: null,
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
    const error: Item = {
      ...ref,
      id: "e_1",
      kind: "error",
      errorType: "rate_limited",
      message: "Slow down",
      retrying: false,
      attempt: null,
      httpStatus: 429,
    };
    const compaction: Item = {
      ...ref,
      id: "c_1",
      kind: "compaction",
      trigger: "auto",
      tokensBefore: 1000,
      tokensAfter: 200,
    };
    const [queued] = recordedClaudeSession.turns[0]!.items.filter((item) => item.kind === "input");
    const input: Item = {
      ...(queued as Extract<Item, { kind: "input" }>),
      id: "msg_q",
      state: "queued",
      turnId: null,
      queuedDuringTurn: "turn_running",
      attachments: [
        {
          name: "shot.png",
          path: "/tmp/shot.png",
          mediaType: "image/png",
          size: 12,
          sha256: "0",
          delivery: "native",
        },
      ],
    };
    const items = paddockVisibleTurnItems({
      ...inputOf({ ...recordedClaudeSession, turns: [] }),
      nodes: [
        { kind: "item", item: error },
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
    const [sent] = recordedClaudeSession.turns[0]!.items.filter((item) => item.kind === "input");
    const input = sent as Extract<Item, { kind: "input" }>;
    const scheduled: Item = {
      ...input,
      message: {
        ...input.message,
        metadata: { ...input.message.metadata, scheduledTask: "sct_1" },
      },
    };
    const items = paddockVisibleTurnItems({
      ...inputOf({ ...recordedClaudeSession, turns: [] }),
      nodes: [
        { kind: "item", item: { ...scheduled, actor: { ...input.actor, kind: "user" } } },
        { kind: "item", item: { ...input, id: "msg_typed" } },
        {
          kind: "item",
          item: { ...scheduled, id: "msg_agent", actor: { ...input.actor, kind: "agent" } },
        },
      ],
    }).map((row) => row.item);
    expect(items[0]).toMatchObject({ type: "user_message", scheduledTaskId: "sct_1" });
    expect(items[1]).not.toHaveProperty("scheduledTaskId");
    expect(items[2]).not.toHaveProperty("scheduledTaskId");
  });

  it("keeps a queued input a stop cancelled as a cancelled message and a steer as sent", () => {
    const [sent] = recordedClaudeSession.turns[0]!.items.filter((item) => item.kind === "input");
    const input = (id: string, edit: Partial<Extract<Item, { kind: "input" }>>): Item => ({
      ...(sent as Extract<Item, { kind: "input" }>),
      id,
      message: { ...(sent as Extract<Item, { kind: "input" }>).message, text: id },
      ...edit,
    });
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
        { kind: "item", item: { ...ref, id: "t_1", kind: "task", taskId: task.id } },
        { kind: "item", item: { ...ref, id: "r_1", kind: "thread", spawnedThreadId: "child" } },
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
    const streamed = withTurn(recordedClaudeSession, (items) =>
      items.map((item) => (item.kind === "text" ? { ...item, text: `${item.text}!` } : item)),
    );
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
    answers: Record<string, { optionIds: string[]; text?: string }> | null,
  ): QuestionItem => ({
    id: "evt_q",
    threadId: "main",
    turnId: "trn_1",
    at,
    position: "0000000014",
    kind: "question",
    questions,
    state,
    answers,
    answeredBy: null,
    answeredAt: state === "pending" ? null : at,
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
    expect(paddockQuestionAnswer(questionItem("pending", null))).toBeUndefined();
  });

  it("leaves out the AskUserQuestion tool call beside its question item", () => {
    const toolCall = recordedClaudeSession.turns
      .flatMap((turn) => turn.items)
      .find((item) => item.kind === "tool_call");
    expect(
      paddockVisibleTurnItems({
        ...inputOf({ ...recordedClaudeSession, turns: [] }),
        nodes: [{ kind: "item", item: { ...toolCall!, rawName: "AskUserQuestion" } as Item }],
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
    const [sent] = recordedClaudeSession.turns[0]!.items.filter((item) => item.kind === "input");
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
    const attachment = (name: string) => ({
      name,
      path: `/tmp/${name}`,
      mediaType: "text/plain",
      size: 5,
      sha256: "0",
      delivery: "native",
    });
    const input = {
      ...(sent as Extract<Item, { kind: "input" }>),
      id: "msg_f",
      message: {
        ...(sent as Extract<Item, { kind: "input" }>).message,
        metadata: paddockMessageMetadata("see the notes", context),
      },
      attachments: [attachment("a.txt"), attachment("b.txt")],
    } as Item;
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
  const [sent] = recordedClaudeSession.turns[0]!.items.filter((item) => item.kind === "input");
  const attachment = (name: string, mediaType: string) => ({
    name,
    path: `/tmp/${name}`,
    mediaType,
    size: 3,
    sha256: "0",
    delivery: "native" as const,
  });
  const queued = (
    message: { readonly text: string; readonly metadata: Record<string, unknown> },
    attachments: ReadonlyArray<ReturnType<typeof attachment>>,
  ): InputItem => {
    const input = sent as InputItem;
    return {
      ...input,
      id: "msg_q",
      state: "queued",
      message: { ...input.message, ...message },
      attachments: [...attachments],
    };
  };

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
        { type: "image", id: "msg_q-0", name: "shot.png", mimeType: "image/png", sizeBytes: 3 },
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
  const shell = recordedClaudeSession.turns[0]!.items.find(
    (item) => item.kind === "tool_call" && item.tool === "shell",
  ) as Extract<Item, { kind: "tool_call" }>;
  const searchRow = (call: {
    readonly tool: string;
    readonly rawName: string;
    readonly input: unknown;
    readonly output: unknown;
    readonly isError?: boolean;
  }) => {
    const item = {
      ...shell,
      id: "msg_search",
      tool: call.tool,
      rawName: call.rawName,
      input: call.input,
      result: { ...shell.result!, output: call.output, isError: call.isError ?? false },
    } as Item;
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
    const [sent] = recordedClaudeSession.turns[0]!.items.filter((item) => item.kind === "input");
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
    const attachment = (name: string, mediaType: string) => ({
      name,
      path: `/tmp/${name}`,
      mediaType,
      size: 5,
      sha256: "0",
      delivery: "native",
    });
    const input = {
      ...(sent as Extract<Item, { kind: "input" }>),
      id: "msg_s",
      message: {
        ...(sent as Extract<Item, { kind: "input" }>).message,
        metadata: paddockMessageMetadata("see these", context),
      },
      attachments: [
        attachment("shot.png", "image/png"),
        attachment("pasted-text.txt", "text/plain"),
      ],
    } as Item;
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
    const [sent] = recordedClaudeSession.turns[0]!.items.filter((item) => item.kind === "input");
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
    const attachment = (name: string, mediaType: string) => ({
      name,
      path: `/tmp/${name}`,
      mediaType,
      size: 5,
      sha256: "0",
      delivery: "native",
    });
    const context = decodeMessageContext({
      version: 1,
      records: [
        record("file", "scan.png", "image/png"),
        record("image", "photo.jpg", "image/jpg"),
        record("image", "shot.webp", "image/webp"),
      ],
    });
    const input = {
      ...(sent as Extract<Item, { kind: "input" }>),
      id: "msg_k",
      message: {
        ...(sent as Extract<Item, { kind: "input" }>).message,
        metadata: paddockMessageMetadata("see these", context),
      },
      attachments: [
        attachment("scan.png", "image/png"),
        attachment("photo.jpg", "image/jpg"),
        attachment("shot.webp", "image/webp"),
      ],
    } as Item;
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
    const [sent] = recordedClaudeSession.turns[0]!.items.filter((item) => item.kind === "input");
    const attachment = (name: string, mediaType: string) => ({
      name,
      path: `/tmp/${name}`,
      mediaType,
      size: 5,
      sha256: "0",
      delivery: "native",
    });
    const input = {
      ...(sent as Extract<Item, { kind: "input" }>),
      id: "msg_m",
      attachments: [
        attachment("shot.PNG", "IMAGE/PNG"),
        attachment("logo.svg", "image/svg+xml"),
        attachment("raw.dng", "image/x-adobe-dng"),
      ],
    } as Item;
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
    const input = recordedClaudeSession.turns[0]!.items.find((item) => item.kind === "input")!;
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
        ...input,
        actor: { kind: "user", id: "viewer-2", name: "Sam@example.com" },
        message: { ...input.message, metadata: { ...metadata, scheduledTask: "forged" } },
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
  const [recordedTurn] = recordedClaudeSession.turns;
  const { items: _items, ...head } = recordedTurn!;
  const at = head.startedAt;
  const ref = { threadId: "main", turnId: head.id, at, position: "0000000090" };
  const textItem = (id: string, edit: Partial<Extract<Item, { kind: "text" }>> = {}): Item => ({
    ...ref,
    id,
    kind: "text",
    text: id,
    state: "complete",
    phase: null,
    stopReason: null,
    modelMessageId: null,
    blockIndex: null,
    ...edit,
  });
  const turnOf = (
    entries: ReadonlyArray<Item | Marker>,
    edit: Partial<TurnHead> = {},
  ): PaddockTimelineNode => ({
    kind: "turn",
    turn: { ...head, ...edit } as TurnHead,
    entries: entries.map((entry): PaddockTimelineEntry =>
      "data" in entry
        ? { kind: "marker", marker: entry as Marker }
        : { kind: "item", item: entry as Item },
    ),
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
          turnOf([textItem("a", { stopReason: "toolUse" }), textItem("b", { stopReason: "stop" })]),
        ]),
      ),
    ).toEqual(["commentary", "final_answer"]);
    const result = { ...head.results[0], text: "answer" } as TurnHead["results"][number];
    expect(
      phaseOf(rows([turnOf([textItem("answer"), textItem("sign-off")], { results: [result] })])),
    ).toEqual(["final_answer", null]);
    expect(phaseOf(rows([turnOf([textItem("a"), textItem("b")])]))).toEqual([null, "final_answer"]);
    expect(
      phaseOf(rows([turnOf([textItem("a"), textItem("b")], { state: "running", endedAt: null })])),
    ).toEqual([null, null]);
    expect(paddockTextPhases({ ...head, state: "running" } as TurnHead, []).size).toBe(0);
  });

  it("matches Claude results to completed text in their own position interval", () => {
    const result = (position: string, text: string) => ({
      ...head.results[0]!,
      position,
      subtype: "success",
      isError: false,
      text,
    });
    const items = [
      textItem("first", { position: "a", text: "Same words" }),
      textItem("progress", { position: "c", text: "Same words" }),
      textItem("second", { position: "d", text: "Done" }),
      textItem("partial", { position: "f", state: "unfinished" }),
      textItem("comment", { position: "h", phase: "commentary" }),
      textItem("last", { position: "j", phase: "final_answer" }),
    ];
    const results = [
      result("b", "Same words"),
      result("e", "Done"),
      result("g", "partial"),
      result("i", "comment"),
      result("k", "last"),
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
    const unmatched = [result("b", "not loaded"), result("bb", "Same words")];
    expect(phaseOf(rows([turnOf(items.slice(0, 3), { results: unmatched })]))).toEqual([
      null,
      null,
      "final_answer",
    ]);
  });

  it("shows an unfinished reply as interrupted, not complete", () => {
    expect(rows([turnOf([textItem("cut", { state: "unfinished" })])])[0]).toMatchObject({
      type: "assistant_message",
      status: "interrupted",
      streaming: false,
    });
  });

  it("shows system inputs as notices and leaves stops and compactions out", () => {
    const [sent] = recordedTurn!.items.filter((item) => item.kind === "input");
    const input = sent as Extract<Item, { kind: "input" }>;
    const system = (reason: Extract<Item, { kind: "input" }>["message"]["reason"]): Item => ({
      ...input,
      id: `sys_${reason}`,
      message: {
        kind: "system",
        text: "Your sandbox was recreated.",
        target: null,
        reason,
        metadata: {},
      },
    });
    const items = rows([
      { kind: "item", item: system("recreated") },
      { kind: "item", item: system("interrupted") },
      {
        kind: "item",
        item: { ...input, id: "stop", message: { ...input.message, kind: "user.stop" } },
      },
    ]);
    expect(items).toMatchObject([
      { type: "system_notice", level: "warning", message: expect.stringContaining("recreated") },
      { type: "system_notice", level: "info", message: expect.stringContaining("interrupted") },
    ]);
    expect(items).toHaveLength(2);
  });

  it("identifies the viewer by actor id across the same cached turn and a fresh history page", () => {
    const input = recordedTurn!.items.find((item) => item.kind === "input") as InputItem;
    const actors: InputItem["actor"][] = [
      { kind: "user", id: "a", name: "Sam" },
      { kind: "user", id: "ab", name: "Sam@example.org" },
      { kind: "user", id: "unnamed", name: " " },
      { kind: "user", id: null, name: null },
      { kind: "service", id: "a", name: null },
      { kind: "agent", id: "a", name: "Sam" },
    ];
    const history = [turnOf(actors.map((actor, index) => ({ ...input, actor, id: `m${index}` })))];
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
    const [sent] = recordedTurn!.items.filter((item) => item.kind === "input");
    const guest: Item = {
      ...(sent as Extract<Item, { kind: "input" }>),
      id: "msg_guest",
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
    const [owner] = rows([{ kind: "item", item: sent! }]);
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
    ]);
    expect(rows([turnOf([textItem("plain")])]).map((item) => item.type)).toEqual([
      "assistant_message",
    ]);
  });

  it("shows sandbox, runtime and settings markers as notices and leaves the rest out", () => {
    const marker = (id: string, kind: string, data: unknown): Marker =>
      ({ id, scope: "agent", turnId: null, at, position: null, kind, data }) as Marker;
    const sandbox = (id: string, transition: string, extra: object = {}) =>
      marker(id, "sandbox", {
        transition,
        trigger: null,
        reason: null,
        message: null,
        snapshotAt: null,
        ...extra,
      });
    const items = rows(
      [
        { kind: "marker", marker: sandbox("m1", "slept") },
        { kind: "marker", marker: sandbox("m2", "woke", { trigger: "message" }) },
        { kind: "marker", marker: sandbox("m3", "lost") },
        {
          kind: "marker",
          marker: sandbox("m4", "failed", { reason: "refused", message: "quota" }),
        },
        {
          kind: "marker",
          marker: sandbox("m4b", "failed", { reason: "daemon_hung", message: "3 reboots" }),
        },
        { kind: "marker", marker: marker("m5", "daemon_upgraded", { from: "0.1.5", to: "0.1.6" }) },
        {
          kind: "marker",
          marker: marker("m6", "config_applied", {
            configRevision: 2,
            changes: [{ change: "model", from: "a", to: "b", action: "changed", error: null }],
          }),
        },
        {
          kind: "marker",
          marker: marker("m6b", "config_applied", {
            configRevision: 3,
            changes: [
              { change: "effort", from: "low", to: "max", action: "changed", error: "unsupported" },
            ],
          }),
        },
        {
          kind: "marker",
          marker: marker("m7", "config_updated", {
            layer: "session",
            configRevision: 2,
            changes: { model: { from: "a", to: "b" }, "env.TOKEN": { from: null, to: "secret" } },
            resetSessions: null,
          }),
        },
        { kind: "marker", marker: marker("m8", "metadata_updated", { changes: {} }) },
      ],
      { cwd: "/home/user/workspace/app" },
    );
    expect(items.map((item) => item.type === "system_notice" && item.message)).toEqual([
      "The sandbox went to sleep.",
      "The sandbox woke up for a new message.",
      "This thread's workspace sandbox was deleted: /home/user/workspace/app",
      "The sandbox could not start: quota",
      "The sandbox was stopped because the agent's runtime stopped responding and restarts did not help. Send a message to try again.",
      "The agent's runtime was upgraded from 0.1.5 to 0.1.6.",
      "Some settings did not apply: effort (unsupported).",
      "Session settings changed: model → b, env.TOKEN.",
    ]);
  });

  it("marks each routine sandbox and runtime notice with its kind and leaves the rest unmarked", () => {
    const marker = (id: string, kind: string, data: unknown): Marker =>
      ({ id, scope: "agent", turnId: null, at, position: null, kind, data }) as Marker;
    const sandbox = (id: string, transition: string, extra: object = {}) =>
      marker(id, "sandbox", {
        transition,
        trigger: null,
        reason: null,
        message: null,
        snapshotAt: null,
        ...extra,
      });
    const items = rows(
      [
        sandbox("s1", "slept"),
        sandbox("s2", "woke", { trigger: "message" }),
        sandbox("s3", "woke", { trigger: "file" }),
        sandbox("s4", "woke", { trigger: "exec" }),
        sandbox("s5", "woke", { trigger: "pty" }),
        sandbox("s6", "woke", { trigger: "fork" }),
        sandbox("s7", "woke"),
        sandbox("s8", "rebooted", { reason: "cold_boot" }),
        sandbox("s9", "rebooted", { reason: "daemon_hung" }),
        sandbox("s10", "lost"),
        sandbox("s11", "recreated"),
        sandbox("s12", "rolled_back"),
        sandbox("s13", "failed", { reason: "refused" }),
        sandbox("s14", "failed", { reason: "daemon_hung" }),
        marker("d1", "daemon_upgraded", { from: "0.2.0", to: "0.2.1" }),
        marker("c1", "config_updated", {
          layer: "agent",
          configRevision: 3,
          changes: { model: { from: "a", to: "b" } },
          resetSessions: false,
        }),
      ].map((entry) => ({ kind: "marker", marker: entry })),
      { cwd: "/home/user/workspace/app" },
    );
    expect(
      items.map((item) =>
        item.type === "system_notice"
          ? [item.message, item.level, item.routine ?? null]
          : [item.type, null, null],
      ),
    ).toEqual([
      ["The sandbox went to sleep.", "info", "sandbox_sleep_wake"],
      ["The sandbox woke up for a new message.", "info", "sandbox_sleep_wake"],
      ["The sandbox woke up to read files.", "info", "sandbox_sleep_wake"],
      ["The sandbox woke up to run a command.", "info", "sandbox_sleep_wake"],
      ["The sandbox woke up for a terminal.", "info", "sandbox_sleep_wake"],
      ["The sandbox woke up for the first time after the fork.", "info", "sandbox_sleep_wake"],
      ["The sandbox woke up.", "info", "sandbox_sleep_wake"],
      ["The sandbox restarted.", "info", "sandbox_restart"],
      ["The sandbox restarted because the agent's runtime stopped responding.", "warning", null],
      ["This thread's workspace sandbox was deleted: /home/user/workspace/app", "error", null],
      ["The sandbox was recreated; the workspace is new and empty.", "warning", null],
      ["The sandbox was rolled back to an older snapshot.", "warning", null],
      ["The sandbox could not start.", "error", null],
      [
        "The sandbox was stopped because the agent's runtime stopped responding and restarts did not help. Send a message to try again.",
        "error",
        null,
      ],
      ["The agent's runtime was upgraded from 0.2.0 to 0.2.1.", "info", "runtime_upgrade"],
      ["Agent settings changed: model → b.", "info", null],
    ]);
  });

  it("folds consecutive retries into one row with their count", () => {
    const error = (id: string, retrying: boolean, attempt: number | null): Item => ({
      ...ref,
      id,
      kind: "error",
      errorType: "rate_limited",
      message: "Slow down",
      retrying,
      attempt,
      httpStatus: 429,
    });
    const recovered = rows([
      turnOf([
        error("e1", true, null),
        error("e2", true, null),
        error("e3", true, null),
        textItem("ok"),
      ]),
    ]);
    expect(recovered).toHaveLength(2);
    expect(recovered[0]).toMatchObject({
      id: "e1",
      type: "error",
      status: "completed",
      retry: { attempt: 3, maxAttempts: null, retryDelayMs: null },
    });
    const failed = rows([
      turnOf([error("e1", true, 1), error("e2", true, 2), error("e3", false, null)], {
        state: "failed",
        reason: "rate_limited",
      } as Partial<TurnHead>),
    ]);
    expect(failed).toMatchObject([
      { id: "e1", type: "error", status: "failed", failure: { class: "usage_limit" } },
    ]);
    const retrying = rows([
      turnOf([error("e1", true, 1), error("e2", true, 2)], { state: "running", endedAt: null }),
    ]);
    expect(retrying).toMatchObject([{ id: "e1", status: "running", retry: { attempt: 2 } }]);
  });

  it("titles a Paddock error by its type and HTTP status, never by its text", () => {
    const title = (errorType: string, httpStatus: number | null = null) =>
      paddockErrorTitle({ errorType, httpStatus });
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
    const error = (
      id: string,
      retrying: boolean,
      attempt: number | null,
      httpStatus: number | null,
    ): Item => ({
      ...ref,
      id,
      kind: "error",
      errorType: "model_unavailable",
      message: retrying ? "No available accounts" : raw,
      retrying,
      attempt,
      httpStatus,
    });
    const retries = [error("e1", true, 1, 503), error("e2", true, 2, 503)];
    const final = error("e3", false, null, null);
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
        reason: "model_unavailable",
        error: final,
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
      rows([turnOf([final], { state: "failed", error: final } as Partial<TurnHead>)]),
    ).toMatchObject([
      { id: "e3", status: "failed", title: "Model service temporarily unavailable" },
    ]);
  });

  it("names the run a usage limit stopped, for the banner", () => {
    const limited: Item = {
      ...ref,
      id: "e_limit",
      kind: "error",
      errorType: "rate_limited",
      message: "Usage limit",
      retrying: false,
      attempt: null,
      httpStatus: 429,
    };
    const nodes = [
      turnOf([limited], { state: "failed", reason: "rate_limited" } as Partial<TurnHead>),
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
    const call: Item = {
      ...ref,
      id: "mcp_1",
      kind: "tool_call",
      tool: "other",
      rawName: "mcp__linear_server__create_issue",
      input: {},
      state: "done",
      result: null,
      progress: null,
      spawnedThreadId: null,
      continuedThreadId: null,
      modelMessageId: null,
      blockIndex: null,
    };
    expect(rows([{ kind: "item", item: call }])[0]).toMatchObject({
      type: "dynamic_tool",
      title: "create issue",
      toolSource: { key: "mcp:linear_server", name: "linear server", kind: "integration" },
    });
  });

  it("shows a running command's live output until its result replaces it", () => {
    const call: Extract<Item, { kind: "tool_call" }> = {
      ...ref,
      id: "sh_1",
      kind: "tool_call",
      tool: "shell",
      rawName: "exec_command",
      input: { command: "make test" },
      state: "running",
      result: null,
      progress: "ok 1\nok 2\n",
      spawnedThreadId: null,
      continuedThreadId: null,
      modelMessageId: null,
      blockIndex: null,
    };
    expect(rows([{ kind: "item", item: call }])[0]).toMatchObject({
      type: "command_execution",
      status: "running",
      output: "ok 1\nok 2\n",
    });
    const done: Item = {
      ...call,
      state: "done",
      progress: null,
      result: {
        messageId: "msg_1",
        output: "ok 1\nok 2\nok 3\n",
        isError: false,
        at,
        modelMessageId: null,
        blockIndex: null,
      },
    };
    expect(rows([{ kind: "item", item: done }])[0]).toMatchObject({
      status: "completed",
      output: "ok 1\nok 2\nok 3\n",
    });
  });

  it("opens a subagent's thread, falls back to its call's output, and reads its facts", () => {
    const [call] = recordedTurn!.items.filter(
      (item) => item.kind === "tool_call" && item.tool === "subagent",
    );
    const child = {
      ...recordedClaudeSession.threads[1]!,
      model: "gpt-5-mini",
      state: "killed",
      reason: "daemon_restart",
      endedAt: at,
    } as Thread;
    const spawn = {
      ...(call as Extract<Item, { kind: "tool_call" }>),
      input: { ...(call as { input: object }).input, model: "gpt-5" },
      result: null,
    };
    const input: PaddockTimelineInput = {
      sessionId: recordedClaudeSession.id,
      harness: recordedClaudeSession.harness,
      nodes: [{ kind: "item", item: spawn }],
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
    const sonnet = { ...spawn, input: { ...(spawn.input as object), model: "sonnet" } };
    expect(
      paddockSubagentFacts({
        ...input,
        nodes: [{ kind: "item", item: sonnet }],
        threads: new Map([[child.id, aliased]]),
      }).get(child.id)?.requestedModel,
    ).toBeNull();
    const [answered] = paddockVisibleTurnItems({
      ...input,
      nodes: [{ kind: "item", item: call! }],
      threads: new Map([[child.id, { ...child, state: "idle", reason: null } as Thread]]),
    });
    expect(answered!.item).toMatchObject({
      type: "subagent",
      result: "42",
    });
  });

  it("never shows a background subagent's launch receipt as its result", () => {
    const [call] = recordedTurn!.items.filter(
      (item) => item.kind === "tool_call" && item.tool === "subagent",
    );
    const receipt = {
      ...(call as Extract<Item, { kind: "tool_call" }>),
      state: "done",
      progress: "Running sleep 240",
      result: {
        ...(call as Extract<Item, { kind: "tool_call" }>).result!,
        output: "Async agent launched successfully.\nagentId: a1 (use SendMessage)",
      },
    } as Item;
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
      scope: "agent",
      turnId: null,
      at,
      position: "1",
      kind: "daemon_upgraded",
      data: { from: "a", to: "b" },
    } as Marker;
    sink.setView(view([{ kind: "marker", id: "evt_1" }]));
    expect(sink.snapshot().nodes).toEqual([]);
    sink.setMarker("evt_1", marker);
    expect(sink.snapshot().nodes).toEqual([{ kind: "marker", marker }]);
    const nodes = inputOf(recordedClaudeSession).nodes;
    expect(paddockTimelineAttachmentRefs([...nodes, { kind: "marker", marker }])).toEqual([]);
  });
});

describe("paddockQueuedInputs", () => {
  const [sent] = recordedClaudeSession.turns[0]!.items.filter((item) => item.kind === "input");
  const input = (
    id: string,
    edit: Partial<InputItem>,
    kind: InputItem["message"]["kind"] = "user.text",
  ): InputItem => ({
    ...(sent as InputItem),
    id,
    message: { ...(sent as InputItem).message, kind },
    ...edit,
  });
  const queued = (id: string, queuedDuringTurn: string | null): PaddockTimelineNode => ({
    kind: "item",
    item: input(id, { state: "queued", turnId: null, queuedDuringTurn }),
  });
  const openTurn = (id: string, first?: InputItem): PaddockTimelineNode => ({
    kind: "turn",
    turn: { ...recordedClaudeSession.turns[0]!, id, state: "running", endedAt: null } as TurnHead,
    entries: first === undefined ? [] : [{ kind: "item", item: first }],
  });
  const endedTurn: PaddockTimelineNode = {
    kind: "turn",
    turn: { ...recordedClaudeSession.turns[0]!, id: "turn_done" } as TurnHead,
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

  it("leaves out an input sent while the thread was idle, which the next turn takes at once", () => {
    expect(deliveries({ nodes: [endedTurn, queued("idle", null)], openTurnId: null })).toEqual([]);
    expect(
      deliveries({
        nodes: [endedTurn, openTurn("turn_new"), queued("idle", null)],
        openTurnId: "turn_new",
      }),
    ).toEqual([]);
  });

  it("leaves an input queued during a compact turn to the next turn", () => {
    const compact = input("compact", { state: "accepted", turnId: "turn_compact" }, "user.compact");
    expect(
      deliveries({
        nodes: [openTurn("turn_compact", compact), queued("held", "turn_compact")],
        openTurnId: "turn_compact",
      }),
    ).toEqual([["held", "next_turn"]]);
  });

  it("holds an input sent while idle behind a compact request until the compact turn ends", () => {
    const request = (state: Partial<InputItem>) =>
      input("compact", { queuedDuringTurn: null, ...state }, "user.compact");
    expect(
      deliveries({
        nodes: [
          endedTurn,
          { kind: "item", item: request({ state: "queued", turnId: null }) },
          queued("behind", null),
        ],
        openTurnId: null,
      }),
    ).toEqual([["behind", "next_turn"]]);
    expect(
      deliveries({
        nodes: [
          endedTurn,
          openTurn("turn_compact", request({ state: "accepted", turnId: "turn_compact" })),
          queued("behind", null),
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
    const message = (edit: Partial<InputItem>) =>
      input("msg_idle", { message: { ...(sent as InputItem).message, text: "hello" }, ...edit });
    const frame = (nodes: PaddockTimelineNode[], openTurnId: string | null) => ({
      nodes,
      openTurnId,
    });
    const queuedMessage = message({ state: "queued", turnId: null, queuedDuringTurn: null });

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
      const request = (edit: Partial<InputItem>) =>
        input("compact", { queuedDuringTurn: null, ...edit }, "user.compact");
      const accepted = request({ state: "accepted", turnId: "turn_compact" });
      const compactTurn = openTurn("turn_compact", accepted);
      const ended: PaddockTimelineNode = {
        kind: "turn",
        turn: { ...recordedClaudeSession.turns[0]!, id: "turn_compact" } as TurnHead,
        entries: [{ kind: "item", item: accepted }],
      };
      const frames = [
        frame(
          [
            previous,
            { kind: "item", item: request({ state: "queued", turnId: null }) },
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
  const [recordedTurn] = recordedClaudeSession.turns;
  const { items: _items, ...head } = recordedTurn!;
  const at = head.startedAt;
  const ref = { threadId: "main", turnId: head.id, at, position: "0000000090" };
  const error = (id: string, retrying: boolean): Item => ({
    ...ref,
    id,
    kind: "error",
    errorType: "rate_limited",
    message: "Slow down",
    retrying,
    attempt: null,
    httpStatus: 429,
  });
  const text = (id: string, edit: Partial<Extract<Item, { kind: "text" }>> = {}): Item => ({
    ...ref,
    id,
    kind: "text",
    text: id,
    state: "complete",
    phase: null,
    stopReason: null,
    modelMessageId: null,
    blockIndex: null,
    ...edit,
  });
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
        error("e1", true),
        text("partial", { state: "superseded" }),
        error("e2", true),
        text("answer"),
      ]),
    ]).map((row) => row.item);
    expect(items).toMatchObject([
      { id: "e1", type: "error", status: "completed", retry: { attempt: 2 } },
      { type: "assistant_message" },
    ]);
  });

  it("settles retries where nonempty plan snapshots arrive, even when the list is later cleared", () => {
    const plan: PlanSnapshotItem = {
      ...ref,
      id: "first",
      kind: "plan",
      entries: [{ text: "Inspect", status: "pending" }],
    };
    const next = { ...plan, id: "next" };
    const clear = { ...plan, id: "clear", entries: [] };
    const running = { state: "running", endedAt: null } as const;
    const entries = [error("a", true), plan, error("b", true), next];
    expect(rows([turn(head.id, entries, running)]).map(({ item }) => item)).toMatchObject([
      { id: "a", status: "completed" },
      { id: "first", type: "todo_list" },
      { id: "b", status: "completed" },
    ]);
    expect(
      rows([turn(head.id, [...entries, error("c", true), clear], running)]).map(({ item }) => item),
    ).toMatchObject([
      { id: "a", status: "completed" },
      { id: "b", status: "completed" },
      { id: "c", status: "running" },
    ]);
  });

  it("still says why a turn ended after a recovered retry", () => {
    const items = rows([
      turn("t1", [error("e1", true), text("ok")], {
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
      turn("t1", [error("e1", true)], { state: "stopped" }),
      turn("t2", [error("e2", true)], { state: "running", endedAt: null }),
    ]).map((row) => row.item);
    expect(items.filter((item) => item.type === "error")).toMatchObject([
      { id: "e1", runId: "t1", status: "interrupted" },
      { id: "e2", runId: "t2", status: "running" },
    ]);
  });

  it("rebuilds a cached reply when its turn settles and its phase changes", () => {
    const cache = paddockTimelineCache();
    const reply = text("answer");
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
      turn("t1", [text("a")], {
        state: "stopped",
        stoppedBy: { kind: "user", id: "guest_abc", name: null },
      }),
      turn("t2", [text("b")], {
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
      const first: PlanSnapshotItem = {
        ...ref,
        kind: "plan",
        id: "first",
        entries: [
          { text: "Inspect", status: "in_progress" },
          { text: "Remove", status: "pending" },
        ],
      };
      const reply = text("Checking", { phase: "commentary" });
      const latest: PlanSnapshotItem = {
        ...first,
        id: "latest",
        entries: [first.entries[0]!, { text: "Verify", status: "pending" }],
      };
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
      expect(
        project(latest, { ...latest, id: "clear", entries: [] }).map((row) => row.item.id),
      ).toEqual([reply.id]);
    });

    it("rewrites a retry row as its retries settle and keeps it while they do not", () => {
      const cache = paddockTimelineCache();
      const [e1, e2, reply] = [error("e1", true), error("e2", true), text("answer")];
      const head = { ...recordedTurn!, items: undefined, state: "running", endedAt: null };
      const running = { ...head, id: "t1" } as unknown as TurnHead;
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
      const input = recordedTurn!.items.find((item) => item.kind === "input") as InputItem;
      const stopped = turn(
        "t1",
        [{ ...input, state: "accepted", turnId: "t1", queuedDuringTurn: "t1" }],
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
      const history = [stopped, turn("t2", [text("reply")], { origin: "harness", triggers: [] })];
      expect(rows(history).map((row) => row.item)).toMatchObject([
        ...expected,
        { type: "assistant_message" },
      ]);
    });

    it("rebuilds a harness turn's notice when a thread or task it names changes", () => {
      const cache = paddockTimelineCache();
      const thread = { ...recordedClaudeSession.threads[1]!, description: "Scan" } as Thread;
      const task = recordedClaudeSession.tasks[0]!;
      const woke = turn("t1", [text("woke")], {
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

    it("drops a thread row once a tool call names its thread, though it was cached", () => {
      const cache = paddockTimelineCache();
      const thread = { ...recordedClaudeSession.threads[1]!, id: "child" } as Thread;
      const threadRef = {
        ...ref,
        id: "r_1",
        kind: "thread",
        spawnedThreadId: "child",
      } as unknown as Item;
      const spawn = {
        ...ref,
        id: "c_1",
        kind: "tool_call",
        tool: "subagent",
        rawName: "Task",
        state: "running",
        input: {},
        progress: null,
        result: null,
        spawnedThreadId: "child",
      } as unknown as Item;
      const threads = new Map([[thread.id, thread]]);
      const alone = build(cache, [{ kind: "item", item: threadRef }], { threads });
      expect(alone.map((row) => row.item.id)).toEqual(["r_1"]);
      const spawned = build(
        cache,
        [
          { kind: "item", item: spawn },
          { kind: "item", item: threadRef },
        ],
        { threads },
      );
      expect(spawned.map((row) => row.item.id)).toEqual(["c_1"]);
    });

    it("rebuilds a cached turn whose thread row a later turn's tool call comes to name", () => {
      const cache = paddockTimelineCache();
      const thread = { ...recordedClaudeSession.threads[1]!, id: "child" } as Thread;
      const threadRef = {
        ...ref,
        id: "r_2",
        kind: "thread",
        spawnedThreadId: "child",
      } as unknown as Item;
      const spawn = {
        ...ref,
        id: "c_2",
        kind: "tool_call",
        tool: "subagent",
        rawName: "Task",
        state: "running",
        input: {},
        progress: null,
        result: null,
        spawnedThreadId: "child",
      } as unknown as Item;
      const threads = new Map([[thread.id, thread]]);
      const first = turn("t1", [threadRef]);
      const alone = build(cache, [first], { threads });
      expect(alone.map((row) => row.item.id)).toContain("r_2");
      expect(build(cache, [first], { threads })).toEqual(alone);
      const named = build(cache, [first, turn("t2", [spawn])], { threads });
      expect(named.map((row) => row.item.id)).not.toContain("r_2");
      expect(named.map((row) => row.item.id)).toContain("c_2");
    });

    it("keeps a turn's start and end notices apart and each of them while the turn is unchanged", () => {
      const cache = paddockTimelineCache();
      const stopped = turn("t1", [text("a")], {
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
      const nodes = [turn("t1", [text("a")], { origin: "system" })];
      const [notice] = build(cache, nodes);
      expect(build(cache, nodes)[0]).toBe(notice);
      expect(build(cache, nodes, { sessionId: "ses_other" })[0]).not.toBe(notice);
    });
  });
});

describe("PaddockTimelineSink", () => {
  const [recordedTurn] = recordedClaudeSession.turns;
  const { items, ...head } = recordedTurn!;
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
