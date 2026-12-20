import { describe, expect, it } from "vite-plus/test";
import {
  selectRetainedTurnFoldAssistantIds,
  turnItemFoldReplyEntry,
  type TurnFoldReplyEntry,
} from "./turnFoldReplies.ts";

const reply = (id: string, text: string) => ({ kind: "assistant", id, text }) as const;
const tool = (toolName: string) =>
  turnItemFoldReplyEntry({ type: "dynamic_tool", toolName } as never);
const work = turnItemFoldReplyEntry(undefined);
const reasoning = turnItemFoldReplyEntry({ type: "reasoning" } as never);
const watch = tool("mcp__t3-code__watch_pull_request");
const answer = reply(
  "answer",
  "Closed #25391, #24213, and #16016 as fixed, plus #16252 since it no longer occurs, each with a reason comment; #25623 was already closed, and #25632 is now updated with main merged in at 0a511f7.",
);
const closing = reply("final", "Watching #25632.");

function retained(entries: TurnFoldReplyEntry[], steerAt?: number) {
  return [
    ...selectRetainedTurnFoldAssistantIds(
      {
        entries,
        steerSegments: steerAt === undefined ? [] : [{ startIndex: steerAt }],
      },
      (entry) => [entry],
    ),
  ];
}

describe("replies retained besides the turn's last text", () => {
  it("keeps the context immediately before an answered question or interactive pause", () => {
    const context = reply("context", "The pin icon is the hover button on the highlighted row.");
    const question = { kind: "question-answer" } as const;
    expect(
      retained([
        reply("early", "Checking the codebase."),
        work,
        context,
        reasoning,
        tool("AskUserQuestion"),
        question,
        work,
        closing,
      ]),
    ).toEqual(["context"]);
    expect(retained([context, work, question, closing])).toEqual([]);
    expect(retained([{ ...context, phase: "commentary" }, question, closing])).toEqual([]);
    const secret = turnItemFoldReplyEntry({ type: "secret_request" } as never);
    expect(
      retained([context, tool("mcp__t3-code__request_secret"), secret, work, closing], 3),
    ).toEqual(["context"]);
    expect(retained([reply("note", "Checking the files now."), closing], 1)).toEqual([]);
  });

  it("does not invalidate the answer when real work, delegation or housekeeping follows", () => {
    for (const gap of [
      [work],
      [reasoning],
      [tool("mcp__t3-code__delegate_task")],
      [watch],
      [watch, watch, watch, watch, watch],
      [watch, reply("note", "The watch is on.")],
    ]) {
      expect(retained([answer, ...gap, closing])).toEqual(["answer"]);
    }
    expect(retained([work, answer, work, closing], 3)).toEqual(["answer"]);
  });

  it("tells a compact explanation from a short progress note before a brief sign-off", () => {
    const before = (text: string, tail: string) =>
      retained([reply("first", text), work, reply("final", tail)]);
    expect(
      before(
        "One row holds twelve seats. Six rows give a total of seventy-two seats in the hall.",
        "All checks passed.",
      ),
    ).toEqual(["first"]);
    expect(before("Checking how many chairs fit per room.", "The file was saved.")).toEqual([]);
    expect(
      before(
        "我原先把预订上限当成了剩余名额。其实上限按整场活动计算，剩余名额还要扣掉已确认和临时占用的席位。",
        "表格已更新。",
      ),
    ).toEqual(["first"]);
  });

  it("respects commentary, narration and full closing answers", () => {
    expect(retained([{ ...answer, phase: "commentary" }, watch, closing])).toEqual([]);
    const report = `- ${answer.text}\n- ${answer.text}`;
    expect(
      retained([{ ...reply("note", report), phase: "commentary" }, work, reply("final", report)]),
    ).toEqual([]);
    expect(retained([reply("note", "Pushed the fix."), watch, closing])).toEqual([]);
    expect(
      retained([
        reply(
          "note",
          `Let me check the changed files, run the unit tests, and read the logs. ${answer.text}`,
        ),
        watch,
        closing,
      ]),
    ).toEqual([]);
    expect(retained([answer, watch, reply("final", `### Final review\n\n${answer.text}`)])).toEqual(
      [],
    );
    for (const text of [
      `Let me know if you want changes. ${answer.text}`,
      `Now I'm confident the fix is right. ${answer.text}`,
      `I'm reviewing the diff. Findings:\n\n- **Finding 1:** ${answer.text}\n- **Finding 2:** ${answer.text}`,
    ]) {
      expect(retained([reply("answer", text), watch, closing])).toEqual(["answer"]);
    }
  });

  it("does not treat an unfinished or partial tail as a conclusion", () => {
    const first = reply("first", "The third column is optional.");
    for (const tail of [
      { ...closing, interrupted: true },
      { ...closing, phase: "partial_answer" },
      { ...closing, phase: "commentary" },
    ] as const) {
      expect(retained([first, work, tail])).toContain(first.id);
    }
  });
});
