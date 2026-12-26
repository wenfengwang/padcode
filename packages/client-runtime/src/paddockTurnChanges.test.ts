import { describe, expect, it } from "vite-plus/test";

import type { SessionSnapshot } from "@paddockai/client";
import { type OrchestrationV2ProjectedTurnItem, RunId } from "@t3tools/contracts";

import recorded from "./paddockTimeline.test-fixture.json" with { type: "json" };
import { paddockVisibleTurnItems, type PaddockTimelineNode } from "./paddockTimeline.ts";
import {
  type PaddockFileChange,
  paddockFileChangeKey,
  paddockTurnChanges,
  paddockTurnChangesKey,
  paddockTurnPatch,
} from "./paddockTurnChanges.ts";

const snapshot = recorded as unknown as SessionSnapshot;

const rows = paddockVisibleTurnItems({
  sessionId: snapshot.id,
  harness: snapshot.harness,
  nodes: snapshot.turns.map(({ items, ...turn }): PaddockTimelineNode => ({
    kind: "turn",
    turn,
    entries: [...items]
      .sort((a, b) => a.position.localeCompare(b.position))
      .map((item) => ({ kind: "item", item })),
  })),
  threads: new Map(snapshot.threads.map((thread) => [thread.id, thread])),
  tasks: new Map(snapshot.tasks.map((task) => [task.id, task])),
});

const write = rows.find((row) => row.item.type === "file_change")!;
const timeline = {
  openTurnId: null,
  loading: false,
  loadingMore: false,
  hasMore: false,
  error: null,
};

function recordedChanges(
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  openTurnId: string | null,
) {
  return paddockTurnChanges({
    ...timeline,
    segments: [{ turn: snapshot.turns[0]!, rows }],
    openTurnId,
  });
}

function withChange(
  change: Partial<PaddockFileChange>,
): ReadonlyArray<OrchestrationV2ProjectedTurnItem> {
  return [
    ...rows,
    {
      ...write,
      position: rows.length,
      item: { ...(write.item as PaddockFileChange), ...change },
    },
  ];
}

describe("paddockTurnChanges", () => {
  it("summarizes a recorded turn's file write as that turn's changed files", () => {
    const { summaries, fileChanges, items } = recordedChanges(rows, null);
    const turnId = snapshot.turns[0]!.id;
    const lastAnswer = rows.findLast((row) => row.item.type === "assistant_message")!.item;
    expect(summaries).toEqual([
      expect.objectContaining({
        runId: turnId,
        checkpointTurnCount: 1,
        status: "ready",
        files: [
          { path: "/home/user/workspace/notes.txt", kind: "added", additions: 1, deletions: 0 },
        ],
        assistantMessageId: lastAnswer.type === "assistant_message" ? lastAnswer.messageId : null,
      }),
    ]);
    expect(fileChanges.get(summaries[0]!.runId)).toEqual([write.item]);
    expect(items.get(paddockFileChangeKey(write.sourceThreadId, write.sourceItemId))).toEqual(
      write.item,
    );
  });

  it("keeps Paddock's thread index through gaps, generation changes and earlier pages", () => {
    const segment = (index: number, generation: number, edited = true) => {
      const id = `run-${index}`;
      const turn = { ...snapshot.turns[0]!, id, index, generation };
      const item = { ...write.item, runId: RunId.make(id) };
      return { turn, rows: edited ? [{ ...write, item }] : [] };
    };
    const recent = [segment(30, 1), segment(41, 2, false), segment(44, 2)];
    for (const segments of [recent, [segment(5, 1), ...recent]]) {
      const changes = paddockTurnChanges({ ...timeline, segments });
      expect(
        changes.summaries.slice(-2).map((summary) => [summary.runId, summary.checkpointTurnCount]),
      ).toEqual([
        ["run-30", 30],
        ["run-44", 44],
      ]);
    }
  });

  it("counts a patch by the lines inside its hunks", () => {
    const { summaries } = recordedChanges(
      withChange({
        newStr: undefined,
        diffStr: "--- a/notes.txt\n+++ b/notes.txt\n@@ -1,2 +1,2 @@\n--- a comment\n+beta\n same\n",
      }),
      null,
    );
    expect(summaries[0]!.files).toEqual([
      { path: "/home/user/workspace/notes.txt", kind: "added", additions: 2, deletions: 1 },
    ]);
  });

  it("counts an edit by the lines that differ, with the kind Paddock reports", () => {
    const { summaries } = recordedChanges(
      [
        ...rows.filter((row) => row.item.type !== "file_change"),
        {
          ...write,
          item: {
            ...(write.item as PaddockFileChange),
            oldStr: "alpha\nbeta\ngamma\n",
            newStr: "alpha\nBETA\ngamma\n",
            changes: [{ operation: "update", path: "/home/user/workspace/notes.txt" }],
          },
        },
      ],
      null,
    );
    expect(summaries[0]!.files).toEqual([
      { path: "/home/user/workspace/notes.txt", kind: "modified", additions: 1, deletions: 1 },
    ]);
  });

  it("splits a multi-file patch into the files Paddock reports", () => {
    const { summaries } = recordedChanges(
      [
        ...rows.filter((row) => row.item.type !== "file_change"),
        {
          ...write,
          item: {
            ...(write.item as PaddockFileChange),
            fileName: "/w/a.ts",
            newStr: undefined,
            diffStr: [
              "*** Begin Patch",
              "*** Update File: a.ts",
              "@@",
              "-old",
              "+new",
              "*** Add File: b.ts",
              "+one",
              "+two",
              "*** Delete File: c.ts",
              "*** Update File: old.ts",
              "*** Move to: new.ts",
              "@@",
              "-x",
              "+y",
              "*** End Patch",
            ].join("\n"),
            changes: [
              { operation: "update", path: "/w/a.ts" },
              { operation: "add", path: "/w/b.ts" },
              { operation: "delete", path: "/w/c.ts" },
              { operation: "update", path: "/w/new.ts", oldPath: "/w/old.ts" },
            ],
          },
        },
      ],
      null,
    );
    expect(summaries[0]!.files).toEqual([
      { path: "/w/a.ts", kind: "modified", additions: 1, deletions: 1 },
      { path: "/w/b.ts", kind: "added", additions: 2, deletions: 0 },
      { path: "/w/c.ts", kind: "deleted", additions: 0, deletions: 0 },
      { path: "/w/new.ts", kind: "renamed", additions: 1, deletions: 1 },
    ]);
  });

  it("leaves out failed edits, running turns and turns without changes", () => {
    expect(recordedChanges(withChange({ status: "failed" }), null).summaries[0]!.files).toEqual([
      { path: "/home/user/workspace/notes.txt", kind: "added", additions: 1, deletions: 0 },
    ]);
    expect(recordedChanges(rows, RunId.make(snapshot.turns[0]!.id)).summaries).toEqual([]);
    expect(
      recordedChanges(
        rows.filter((row) => row.item.type !== "file_change"),
        null,
      ).summaries,
    ).toEqual([]);
  });
});

describe("paddockTurnChangesKey", () => {
  it("publishes history completion even if the last page adds no edits", () => {
    const complete = paddockTurnChanges({ ...timeline, segments: [] });
    expect(complete.history).toBe("complete");
    for (const paging of [
      { loading: true },
      { hasMore: true },
      { loadingMore: true },
      { error: "offline" },
    ]) {
      const pending = paddockTurnChanges({ ...timeline, ...paging, segments: [] });
      expect(pending.history).not.toBe("complete");
      expect(paddockTurnChangesKey(pending)).not.toBe(paddockTurnChangesKey(complete));
    }
  });

  it("distinguishes changes to summaries and file tool call revisions", () => {
    const key = paddockTurnChangesKey(recordedChanges(rows, null));
    expect(paddockTurnChangesKey(recordedChanges([...rows], null))).toBe(key);
    expect(paddockTurnChangesKey(recordedChanges(withChange({ status: "failed" }), null))).not.toBe(
      key,
    );
    expect(
      paddockTurnChangesKey(recordedChanges(rows, RunId.make(snapshot.turns[0]!.id))),
    ).not.toBe(key);
  });
});

describe("paddockTurnPatch", () => {
  const edit = (fileName: string, oldStr: string, newStr: string): PaddockFileChange => ({
    ...(write.item as PaddockFileChange),
    fileName,
    oldStr,
    newStr,
    changes: [{ operation: "update", path: fileName }],
  });

  it("names a recorded turn's written file relative to the workspace", () => {
    expect(paddockTurnPatch([write.item as PaddockFileChange], "/home/user/workspace")).toEqual({
      patch: "--- notes.txt\n+++ notes.txt\n@@ -0,0 +1,1 @@\n+alpha\n",
      truncated: false,
    });
  });

  it("shows each file once, with its edits in the order the turn made them", () => {
    const { patch } = paddockTurnPatch(
      [
        edit("/w/a.ts", "one\ntwo\n", "ONE\ntwo\n"),
        edit("/w/b.ts", "x\n", "y\n"),
        edit("/w/a.ts", "ONE\ntwo\n", "ONE\nTWO\n"),
      ],
      "/w",
    );
    expect(patch).toBe(
      [
        "--- a.ts",
        "+++ a.ts",
        "@@ -1,2 +1,2 @@",
        "-one",
        "+ONE",
        " two",
        "@@ -1,2 +1,2 @@",
        " ONE",
        "-two",
        "+TWO",
        "--- b.ts",
        "+++ b.ts",
        "@@ -1,1 +1,1 @@",
        "-x",
        "+y",
        "",
      ].join("\n"),
    );
  });

  it("reports an edit cut for transport, and is empty for a turn without edits", () => {
    expect(
      paddockTurnPatch([edit("/w/a.ts", "before\n", "after\n… output truncated for transport")])
        .truncated,
    ).toBe(true);
    expect(paddockTurnPatch([])).toEqual({ patch: "", truncated: false });
  });
});
