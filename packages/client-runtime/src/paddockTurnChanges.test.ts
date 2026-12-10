import { describe, expect, it } from "vite-plus/test";

import type { SessionSnapshot } from "@paddockai/client";
import { type OrchestrationV2ProjectedTurnItem, RunId } from "@t3tools/contracts";

import recorded from "./paddockTimeline.test-fixture.json" with { type: "json" };
import { paddockVisibleTurnItems, type PaddockTimelineNode } from "./paddockTimeline.ts";
import {
  type PaddockFileChange,
  paddockFileChangeKey,
  paddockTurnChanges,
} from "./paddockTurnChanges.ts";

const snapshot = recorded as unknown as SessionSnapshot;

const rows = paddockVisibleTurnItems({
  sessionId: snapshot.id,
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
    const { summaries, fileChanges, items } = paddockTurnChanges(rows, null);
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

  it("counts a patch by the lines inside its hunks", () => {
    const { summaries } = paddockTurnChanges(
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
    const { summaries } = paddockTurnChanges(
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
    const { summaries } = paddockTurnChanges(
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
    expect(paddockTurnChanges(withChange({ status: "failed" }), null).summaries[0]!.files).toEqual([
      { path: "/home/user/workspace/notes.txt", kind: "added", additions: 1, deletions: 0 },
    ]);
    expect(paddockTurnChanges(rows, RunId.make(snapshot.turns[0]!.id)).summaries).toEqual([]);
    expect(
      paddockTurnChanges(
        rows.filter((row) => row.item.type !== "file_change"),
        null,
      ).summaries,
    ).toEqual([]);
  });
});
