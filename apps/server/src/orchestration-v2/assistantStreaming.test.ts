import {
  MessageId,
  ProviderDriverKind,
  type ResponseStreamingMode,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import { assert, describe, expect, it, vi } from "vite-plus/test";
import { makeAssistantStreamingFilter, splitBufferedAssistantText } from "./assistantStreaming.ts";

describe("V2 assistant streaming", () => {
  it("keeps code fences intact", () => {
    expect(splitBufferedAssistantText("Intro\n\n```ts\nx()\n\n")).toEqual({
      ready: "Intro\n\n",
      rest: "```ts\nx()\n\n",
    });
    expect(splitBufferedAssistantText("```ts\nx()\n```\nrest")).toEqual({
      ready: "```ts\nx()\n```\n",
      rest: "rest",
    });
    expect(splitBufferedAssistantText("```a``` is inline.\n\n```\ncode\n\nmore\n")).toEqual({
      ready: "```a``` is inline.\n\n",
      rest: "```\ncode\n\nmore\n",
    });
    expect(splitBufferedAssistantText("Intro\n\n- ```ts\n  x()\n\n  y()")).toEqual({
      ready: "Intro\n\n",
      rest: "- ```ts\n  x()\n\n  y()",
    });
    expect(splitBufferedAssistantText("Intro\n\n- ```ts\n  x()\n\n  ```\nrest")).toEqual({
      ready: "Intro\n\n- ```ts\n  x()\n\n  ```\n",
      rest: "rest",
    });
    expect(splitBufferedAssistantText("Intro\n\n1. ~~~ts\n   x()\n\n   y()")).toEqual({
      ready: "Intro\n\n",
      rest: "1. ~~~ts\n   x()\n\n   y()",
    });
    expect(splitBufferedAssistantText("Intro\n\n-\t```ts\n    x()\n\n\t```\nrest")).toEqual({
      ready: "Intro\n\n-\t```ts\n    x()\n\n\t```\n",
      rest: "rest",
    });
    expect(splitBufferedAssistantText("- ```\n  x\n```\n\nbody\n```\nafter")).toEqual({
      ready: "- ```\n  x\n```\n\nbody\n```\n",
      rest: "after",
    });
    expect(splitBufferedAssistantText("Intro\n\n    - ```\n    output\n\nAfter\n\n")).toEqual({
      ready: "Intro\n\n    - ```\n    output\n\nAfter\n\n",
      rest: "",
    });
  });
});

it("holds a streamed section heading until its content has a boundary", () => {
  expect(splitBufferedAssistantText("Intro\n\n## Results\n\n")).toEqual({
    ready: "Intro\n\n",
    rest: "## Results\n\n",
  });
  expect(splitBufferedAssistantText("**Results**\n\nBody\n\nNext")).toEqual({
    ready: "**Results**\n\nBody\n\n",
    rest: "Next",
  });
});

type Step =
  // A snapshot at `at` ms, and the text it delivers at once (null when held back).
  | { readonly at: number; readonly text: string; readonly shows: string | null }
  | { readonly at: number; readonly final: string }
  | { readonly id: string; readonly at: number; readonly text: string; readonly shows: string }
  // Held snapshots due by `idle` ms, delivered whole.
  | { readonly idle: number; readonly shows: ReadonlyArray<string> }
  | { readonly dueAt: number | null };

const createdAt = DateTime.makeUnsafe(0);
const snapshot = (id: string, text: string, streaming: boolean) =>
  ({
    type: "message.updated",
    driver: ProviderDriverKind.make("codex"),
    message: {
      createdBy: "agent",
      creationSource: "provider",
      id: MessageId.make(id),
      threadId: ThreadId.make("thread"),
      runId: null,
      nodeId: null,
      role: "assistant",
      text,
      attachments: [],
      streaming,
      createdAt,
      updatedAt: createdAt,
    },
  }) satisfies ProviderAdapter.ProviderAdapterV2Event;
const shown = (event: ProviderAdapter.ProviderAdapterV2Event | null) =>
  event?.type === "message.updated" ? event.message.text : null;

type StreamingCase = {
  readonly name: string;
  readonly mode?: ResponseStreamingMode;
  readonly steps: ReadonlyArray<Step>;
};

const paragraphCases: ReadonlyArray<StreamingCase> = [
  {
    name: "an unfinished code fence",
    steps: [
      { at: 0, text: "A\n\n```ts\nx()", shows: "A\n\n" },
      { dueAt: 800 },
      { idle: 799, shows: [] },
      { idle: 800, shows: ["A\n\n```ts\nx()"] },
      { dueAt: null },
      { at: 1_300, text: "A\n\n```ts\nx()\n```\n\nB", shows: "A\n\n```ts\nx()\n```\n\n" },
    ],
  },
  {
    name: "a list's partial last item",
    steps: [
      { at: 0, text: "Steps:\n\n- one\n- tw", shows: "Steps:\n\n- one\n" },
      { idle: 800, shows: ["Steps:\n\n- one\n- tw"] },
      { at: 1_300, text: "Steps:\n\n- one\n- two\n- th", shows: "Steps:\n\n- one\n- two\n" },
    ],
  },
  {
    name: "an incomplete table row",
    steps: [
      { at: 0, text: "Intro.\n\n| a | b |\n|---|---|\n| 1 |", shows: "Intro.\n\n" },
      { idle: 800, shows: ["Intro.\n\n| a | b |\n|---|---|\n| 1 |"] },
      {
        at: 1_300,
        text: "Intro.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nAfter",
        shows: "Intro.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n",
      },
    ],
  },
  {
    name: "more of the same paragraph after an idle delivery",
    steps: [
      { at: 0, text: "A\n\nB", shows: "A\n\n" },
      { idle: 800, shows: ["A\n\nB"] },
      { at: 900, text: "A\n\nB more", shows: null },
      { idle: 1_699, shows: [] },
      { idle: 1_700, shows: ["A\n\nB more"] },
      { idle: 5_000, shows: [] },
      // Its only boundary is behind what the idle delivery showed.
      { at: 5_100, text: "A\n\nB more and", shows: null },
      { at: 5_200, text: "A\n\nB more and.\n\nC", shows: "A\n\nB more and.\n\n" },
      { at: 5_300, final: "A\n\nB more and.\n\nC." },
      { idle: 10_000, shows: [] },
    ],
  },
  {
    name: "completion at the idle deadline",
    steps: [
      { at: 0, text: "A\n\nB", shows: "A\n\n" },
      { at: 800, final: "A\n\nB." },
      { idle: 800, shows: [] },
    ],
  },
  {
    name: "completion right after an idle delivery at the same instant",
    steps: [
      { at: 0, text: "A\n\nB", shows: "A\n\n" },
      { idle: 800, shows: ["A\n\nB"] },
      { at: 800, final: "A\n\nB." },
      { idle: 5_000, shows: [] },
    ],
  },
  {
    name: "several fast paragraphs inside the throttle",
    steps: [
      { at: 0, text: "A\n\nB", shows: "A\n\n" },
      { at: 100, text: "A\n\nB\n\nC", shows: null },
      { at: 200, text: "A\n\nB\n\nC\n\nD", shows: null },
      { at: 300, text: "A\n\nB\n\nC\n\nD\n\nE", shows: null },
      { idle: 1_099, shows: [] },
      { idle: 1_100, shows: ["A\n\nB\n\nC\n\nD\n\nE"] },
    ],
  },
  {
    name: "two messages due at different times",
    steps: [
      { id: "a", at: 0, text: "A\n\nx", shows: "A\n\n" },
      { id: "b", at: 300, text: "B\n\ny", shows: "B\n\n" },
      { dueAt: 800 },
      { idle: 800, shows: ["A\n\nx"] },
      { dueAt: 1_100 },
      { idle: 1_100, shows: ["B\n\ny"] },
    ],
  },
  {
    name: "empty text",
    steps: [{ at: 0, text: "", shows: null }, { dueAt: null }],
  },
  {
    name: "whitespace-only text",
    steps: [
      { at: 0, text: " \n", shows: null },
      { idle: 800, shows: [" \n"] },
      { idle: 5_000, shows: [] },
    ],
  },
  {
    // Rewrites replace delivered text: shorter at once, same length after the throttle.
    name: "provider rewrites and truncation",
    steps: [
      { at: 0, text: "Original long paragraph.\n\n", shows: "Original long paragraph.\n\n" },
      { at: 1_000, text: "New.\n\n", shows: "New.\n\n" },
      { at: 1_100, text: "Old.\n\n", shows: null },
      { idle: 1_900, shows: ["Old.\n\n"] },
      { at: 2_500, text: "Old", shows: null },
      { idle: 3_300, shows: ["Old"] },
      { at: 4_000, text: "", shows: null },
      { idle: 4_800, shows: [""] },
    ],
  },
  {
    name: "a rewrite that drops an open code fence",
    steps: [
      { at: 0, text: "Intro\n\n```ts\nx()\n", shows: "Intro\n\n" },
      { at: 400, text: "Retry\n\n- a\n- b", shows: "Retry\n\n- a\n" },
    ],
  },
  {
    name: "paragraphs separated by carriage-return line endings",
    steps: [
      { at: 0, text: "Intro\r\rBody", shows: "Intro\r\r" },
      { dueAt: 800 },
      { idle: 800, shows: ["Intro\r\rBody"] },
      { at: 1_200, text: "Intro\r\rBody\r\rNext", shows: "Intro\r\rBody\r\r" },
    ],
  },
  {
    name: "CRLF split across snapshots",
    steps: [
      { at: 0, text: "Intro\r", shows: null },
      { at: 400, text: "Intro\r\nBody", shows: null },
      { at: 800, text: "Intro\r\nBody\r\n\r", shows: "Intro\r\nBody\r\n\r" },
      { at: 1_200, text: "Intro\r\nBody\r\n\r\nNext", shows: "Intro\r\nBody\r\n\r\n" },
      { idle: 2_000, shows: ["Intro\r\nBody\r\n\r\nNext"] },
    ],
  },
  {
    name: "turn mode",
    mode: "turn",
    steps: [{ at: 0, text: "A\n\nB", shows: null }, { dueAt: null }],
  },
];
const liveCases: ReadonlyArray<StreamingCase> = [
  {
    name: "snapshots inside the interval, delivering the latest at its end",
    steps: [
      { at: 0, text: "H", shows: "H" },
      { at: 30, text: "He", shows: null },
      { dueAt: 100 },
      { at: 60, text: "Hel", shows: null },
      { dueAt: 100 },
      { idle: 99, shows: [] },
      { idle: 100, shows: ["Hel"] },
      { dueAt: null },
      { at: 150, text: "Hell", shows: null },
      { dueAt: 200 },
      // A late wake finds the held snapshot already replaced by a newer delivery.
      { at: 210, text: "Hello", shows: "Hello" },
      { idle: 210, shows: [] },
      { at: 400, text: "Hello there", shows: "Hello there" },
      { idle: 5_000, shows: [] },
    ],
  },
  {
    name: "text whatever its Markdown structure",
    steps: [
      { at: 0, text: "Intro\n\n```ts\nx(", shows: "Intro\n\n```ts\nx(" },
      { at: 100, text: "Intro\n\n```ts\nx()\n", shows: "Intro\n\n```ts\nx()\n" },
      {
        at: 200,
        text: "Intro\n\n```ts\nx()\n```\n\n| a |",
        shows: "Intro\n\n```ts\nx()\n```\n\n| a |",
      },
      {
        at: 300,
        text: "Intro\n\n```ts\nx()\n```\n\n| a |\n|---|\n- it",
        shows: "Intro\n\n```ts\nx()\n```\n\n| a |\n|---|\n- it",
      },
    ],
  },
  {
    name: "a snapshot that repeats the shown text",
    steps: [
      { at: 0, text: "A", shows: "A" },
      { at: 50, text: "AB", shows: null },
      { at: 70, text: "A", shows: null },
      { dueAt: 100 },
      { idle: 100, shows: [] },
      { at: 300, text: "A", shows: null },
      { idle: 5_000, shows: [] },
    ],
  },
  {
    // A shorter rewrite that keeps the start waits for the message to go idle; others replace it.
    name: "a truncation of the shown text",
    steps: [
      { at: 0, text: "Hello world", shows: "Hello world" },
      { at: 200, text: "Hello", shows: null },
      { dueAt: 1_000 },
      { idle: 999, shows: [] },
      { idle: 1_000, shows: ["Hello"] },
      { at: 1_050, text: "Bye", shows: null },
      { idle: 1_100, shows: ["Bye"] },
      { at: 1_300, text: "Hi", shows: "Hi" },
    ],
  },
  {
    name: "completion while a snapshot is held",
    steps: [
      { at: 0, text: "A", shows: "A" },
      { at: 50, text: "AB", shows: null },
      { at: 60, final: "ABC" },
      { idle: 100, shows: [] },
      { idle: 5_000, shows: [] },
    ],
  },
  {
    name: "completion right after a delivery",
    steps: [
      { at: 0, text: "A", shows: "A" },
      { at: 10, final: "A" },
      { at: 20, final: "A." },
    ],
  },
  {
    name: "two messages, each on its own interval",
    steps: [
      { id: "a", at: 0, text: "a1", shows: "a1" },
      { id: "b", at: 30, text: "b1", shows: "b1" },
      { id: "a", at: 50, text: "a2", shows: null },
      { id: "b", at: 80, text: "b2", shows: null },
      { dueAt: 100 },
      { idle: 100, shows: ["a2"] },
      { dueAt: 130 },
      { idle: 130, shows: ["b2"] },
      { dueAt: null },
    ],
  },
  {
    name: "empty text",
    steps: [{ at: 0, text: "", shows: null }, { dueAt: null }, { at: 10, text: "A", shows: "A" }],
  },
];

function replay(mode: ResponseStreamingMode, steps: ReadonlyArray<Step>) {
  const filter = makeAssistantStreamingFilter(mode, 800);
  for (const step of steps) {
    if ("dueAt" in step) assert.equal(filter.nextIdleFlushAt(), step.dueAt);
    else if ("idle" in step)
      assert.deepEqual(filter.takeIdleFlushes(step.idle).map(shown), [...step.shows]);
    else if ("final" in step)
      assert.equal(shown(filter.filter(snapshot("m", step.final, false), step.at)), step.final);
    else
      assert.equal(
        shown(filter.filter(snapshot("id" in step ? step.id : "m", step.text, true), step.at)),
        step.shows,
      );
  }
}

// `holds` only predicts: asking first must leave every delivery and deadline as it was.
function replayPredicting(mode: ResponseStreamingMode, steps: ReadonlyArray<Step>) {
  const filter = makeAssistantStreamingFilter(mode, 800);
  for (const step of steps) {
    if ("dueAt" in step) assert.equal(filter.nextIdleFlushAt(), step.dueAt);
    else if ("idle" in step)
      assert.deepEqual(filter.takeIdleFlushes(step.idle).map(shown), [...step.shows]);
    else {
      const event =
        "final" in step
          ? snapshot("m", step.final, false)
          : snapshot("id" in step ? step.id : "m", step.text, true);
      // Asking about this snapshot, or one that is never filtered, moves no deadline.
      const dueAt = filter.nextIdleFlushAt();
      const held = filter.holds(event, step.at);
      filter.holds(snapshot("never-filtered", `${step.at}\n\ntail`, true), step.at);
      assert.equal(filter.nextIdleFlushAt(), dueAt);
      const delivered = filter.filter(event, step.at);
      assert.equal(held, delivered === null);
      assert.equal(shown(delivered), "final" in step ? step.final : step.shows);
    }
  }
  assert.isFalse(
    filter
      .takeIdleFlushes(Number.MAX_SAFE_INTEGER)
      .some((event) => event.type === "message.updated" && event.message.id === "never-filtered"),
  );
}

it.each(paragraphCases)("paragraph streaming holds and idle-delivers $name", ({ mode, steps }) =>
  replay(mode ?? "paragraph", steps),
);
it.each(paragraphCases)("predicts what the filter holds for $name", ({ mode, steps }) =>
  replayPredicting(mode ?? "paragraph", steps),
);
it.each(liveCases)("live streaming delivers $name", ({ steps }) => replay("live", steps));
it.each(liveCases)("predicts what live streaming holds for $name", ({ steps }) =>
  replayPredicting("live", steps),
);

it("live streaming delivers a steady stream every 100ms, ending with the latest text", () => {
  const filter = makeAssistantStreamingFilter("live", 800);
  const deliveries: Array<{ readonly at: number; readonly text: string }> = [];
  let text = "";
  // Snapshots every 20ms for a second; the wake runs when it is due, before the next snapshot.
  for (let at = 0; at <= 1_000; at += 20) {
    const due = filter.nextIdleFlushAt();
    if (due !== null && due <= at)
      for (const event of filter.takeIdleFlushes(due))
        deliveries.push({ at: due, text: shown(event)! });
    text += "x";
    const delivered = filter.filter(snapshot("m", text, true), at);
    if (delivered) deliveries.push({ at, text: shown(delivered)! });
  }
  for (const event of filter.takeIdleFlushes(filter.nextIdleFlushAt() ?? 0))
    deliveries.push({ at: 1_100, text: shown(event)! });
  expect(deliveries.map(({ at }) => at)).toEqual(
    Array.from({ length: 12 }, (_, index) => index * 100),
  );
  expect(deliveries.at(-1)?.text).toBe(text);
  for (const [index, delivery] of deliveries.entries())
    if (index > 0) expect(delivery.text.length).toBeGreaterThan(deliveries[index - 1]!.text.length);
});

const turnItem = (
  item:
    | {
        readonly type: "reasoning";
        readonly id: string;
        readonly text: string;
        readonly streaming: boolean;
      }
    | { readonly type: "file_search"; readonly id: string },
) =>
  ({
    type: "turn_item.updated",
    driver: ProviderDriverKind.make("codex"),
    turnItem: {
      ...item,
      id: TurnItemId.make(item.id),
      threadId: ThreadId.make("thread"),
      runId: null,
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "running",
      title: null,
      startedAt: null,
      completedAt: null,
      updatedAt: createdAt,
    },
  }) satisfies ProviderAdapter.ProviderAdapterV2Event;

it("live streaming passes tool calls through while it throttles reasoning and messages", () => {
  const filter = makeAssistantStreamingFilter("live", 800);
  const reasoningText = (event: ProviderAdapter.ProviderAdapterV2Event | null | undefined) =>
    event?.type === "turn_item.updated" && event.turnItem.type === "reasoning"
      ? event.turnItem.text
      : null;
  const reasoning = (text: string, streaming = true) =>
    turnItem({ type: "reasoning", id: "r", text, streaming });
  const tool = turnItem({ type: "file_search", id: "t" });

  assert.equal(reasoningText(filter.filter(reasoning("Think"), 0)), "Think");
  assert.strictEqual(filter.filter(tool, 20), tool);
  assert.isNull(filter.filter(reasoning("Thinking"), 40));
  assert.equal(shown(filter.filter(snapshot("m", "Answer", true), 50)), "Answer");
  assert.strictEqual(filter.filter(tool, 60), tool);
  assert.isNull(filter.filter(snapshot("m", "Answer more", true), 70));
  assert.isFalse(filter.holds(tool, 80));
  const due = filter.takeIdleFlushes(100);
  assert.deepEqual(due.map(reasoningText), ["Thinking"]);
  assert.equal(filter.nextIdleFlushAt(), 150);
  assert.equal(
    reasoningText(filter.filter(reasoning("Thinking done", false), 120)),
    "Thinking done",
  );
  assert.deepEqual(filter.takeIdleFlushes(150).map(shown), ["Answer more"]);
  assert.deepEqual(filter.takeIdleFlushes(5_000), []);
});

it("scans each streamed line once while a long code fence is still open", () => {
  const filter = makeAssistantStreamingFilter("paragraph", 800);
  const lineCount = 400;
  let text = "Intro\n\n```ts\n";
  const indexOf = vi.spyOn(String.prototype, "indexOf");
  try {
    for (let line = 0; line < lineCount; line++) {
      text += `const value${line} = ${line};\n`;
      filter.filter(snapshot("m", text, true), line * 400);
    }
    const newlineSearches = indexOf.mock.calls.filter(([search]) => search === "\n").length;
    expect(newlineSearches).toBeLessThan(lineCount * 4);
  } finally {
    indexOf.mockRestore();
  }
  text += "```\n";
  assert.equal(shown(filter.filter(snapshot("m", text, true), lineCount * 400)), text);
});
