import { describe, expect, it } from "vite-plus/test";

import type { SessionSnapshot } from "@paddockai/client";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts";

import recorded from "./paddockTimeline.test-fixture.json" with { type: "json" };
import { paddockVisibleTurnItems, type PaddockTimelineNode } from "./paddockTimeline.ts";
import { type PaddockFileChange, paddockTurnChanges } from "./paddockTurnChanges.ts";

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
    const { summaries, fileChanges } = paddockTurnChanges(rows);
    const turnId = snapshot.turns[0]!.id;
    const lastAnswer = rows.findLast((row) => row.item.type === "assistant_message")!.item;
    expect(summaries).toEqual([
      expect.objectContaining({
        runId: turnId,
        checkpointTurnCount: 1,
        status: "ready",
        files: [
          { path: "/home/user/workspace/notes.txt", kind: "modified", additions: 1, deletions: 0 },
        ],
        assistantMessageId: lastAnswer.type === "assistant_message" ? lastAnswer.messageId : null,
      }),
    ]);
    expect(fileChanges.get(summaries[0]!.runId)).toEqual([write.item]);
  });

  it("adds every edit of a file and counts a recorded patch by its lines", () => {
    const { summaries } = paddockTurnChanges(
      withChange({
        newStr: undefined,
        diffStr: "--- a/notes.txt\n+++ b/notes.txt\n@@ -1 +1,2 @@\n-alpha\n+beta\n+gamma\n",
      }),
    );
    expect(summaries[0]!.files).toEqual([
      { path: "/home/user/workspace/notes.txt", kind: "modified", additions: 3, deletions: 1 },
    ]);
  });

  it("leaves out failed edits and turns without changes", () => {
    expect(paddockTurnChanges(withChange({ status: "failed" })).summaries[0]!.files).toHaveLength(
      1,
    );
    expect(
      paddockTurnChanges(rows.filter((row) => row.item.type !== "file_change")).summaries,
    ).toEqual([]);
  });
});
