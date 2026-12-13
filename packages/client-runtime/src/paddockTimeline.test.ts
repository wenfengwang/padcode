import { describe, expect, it } from "vite-plus/test";

import type { Item, QuestionItem, SessionSnapshot, Task, Thread } from "@paddockai/client";
import {
  EnvironmentId,
  MessageId,
  OrchestrationMessageContext,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";

import recorded from "./paddockTimeline.test-fixture.json" with { type: "json" };
import {
  paddockPendingBackgroundTasks,
  paddockPendingUserInput,
  paddockQuestionAnswer,
  paddockQuestionDraftAnswers,
  paddockTokenUsage,
  paddockVisibleTurnItems,
  type PaddockTimelineCache,
  type PaddockTimelineInput,
  type PaddockTimelineNode,
  paddockMessageMetadata,
  paddockMessageView,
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

  it("maps each item kind to the T3 row type the renderers know", () => {
    expect(items.map((item) => item.type)).toEqual([
      "user_message",
      "todo_list",
      "todo_list",
      "todo_list",
      "command_execution",
      "file_change",
      "dynamic_tool",
      "todo_list",
      "subagent",
      "command_execution",
      "command_execution",
      "todo_list",
      "todo_list",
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
    const shell = items[4]!;
    expect(shell).toMatchObject({
      type: "command_execution",
      input: "echo hello-from-shell && ls / | head -3",
      output: "hello-from-shell\nbin\nbin.usr-is-merged\nboot",
      status: "completed",
    });
    expect(items[5]).toMatchObject({
      type: "file_change",
      fileName: "/home/user/workspace/notes.txt",
      newStr: "alpha\n",
    });
    expect(items[6]).toMatchObject({ type: "dynamic_tool", toolName: "Read" });
  });

  it("joins a subagent call to the thread it spawned", () => {
    const subagent = items[8]!;
    expect(subagent).toMatchObject({
      type: "subagent",
      title: "Compute 6*7",
      prompt: "Compute 6*7 and reply with just the number.",
      status: "completed",
      childThreadId: null,
    });
  });

  it("shows a background task where it started, with its state and output", () => {
    expect(items[10]).toMatchObject({
      type: "command_execution",
      input: "sleep 2 && echo bg-done",
      output: "bg-done\n",
      exitCode: 0,
      status: "completed",
      title: "Sleep briefly then print bg-done",
    });
  });

  it("maps plan entries to todo steps", () => {
    const last = items.filter((item) => item.type === "todo_list").at(-1)!;
    expect(last.type === "todo_list" && last.steps.map((step) => step.status)).toEqual([
      "completed",
      "completed",
      "completed",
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

  it("keeps streaming reasoning even before it has text", () => {
    const thinking = withTurn(recordedClaudeSession, (items) =>
      items.map((item) =>
        item.kind === "reasoning" ? { ...item, state: "streaming" as const } : item,
      ),
    );
    const types = paddockVisibleTurnItems(inputOf(thinking)).map((row) => row.item.type);
    expect(types.filter((type) => type === "reasoning")).toHaveLength(2);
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
        { kind: "item", item: input("queued", { state: "queued", turnId: null }) },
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
    const cache: PaddockTimelineCache = new WeakMap();
    const first = paddockVisibleTurnItems(inputOf(recordedClaudeSession), cache);
    const streamed = withTurn(recordedClaudeSession, (items) =>
      items.map((item) => (item.kind === "text" ? { ...item, text: `${item.text}!` } : item)),
    );
    const second = paddockVisibleTurnItems(inputOf(streamed), cache);
    expect(
      second
        .slice(0, -1)
        .filter((row, index) => row !== first[index])
        .map((row) => row.item.type),
    ).toEqual(["subagent", "command_execution"]);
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

describe("paddockPendingBackgroundTasks", () => {
  const task = (overrides: Partial<Task>): Task =>
    ({
      id: "task_1",
      threadId: "main",
      kind: "shell",
      command: "npm run dev",
      description: "dev server",
      state: "running",
      ...overrides,
    }) as Task;

  it("lists the running and unknown tasks of the main thread", () => {
    expect(
      paddockPendingBackgroundTasks([
        task({}),
        task({ id: "task_2", kind: "monitor", command: null, description: null, state: "unknown" }),
        task({ id: "task_3", state: "completed" }),
        task({ id: "task_4", threadId: "thr_child" }),
      ]),
    ).toEqual([
      { taskId: "task_1", kind: "command", description: "dev server", command: "npm run dev" },
      { taskId: "task_2", kind: "monitor" },
    ]);
  });
});

const decodeMessageContext = Schema.decodeSync(OrchestrationMessageContext);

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
    expect(paddockMessageView("something else", metadata)).toEqual({
      text: "see @terminal:ctx_1",
      context,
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
