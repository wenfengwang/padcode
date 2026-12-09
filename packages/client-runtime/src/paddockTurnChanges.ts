import {
  CheckpointRef,
  type MessageId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  type RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { ThreadCheckpointSummary } from "./state/threadCheckpoints.ts";

export type PaddockFileChange = Extract<OrchestrationV2TurnItem, { type: "file_change" }>;

export interface PaddockTurnChanges {
  readonly summaries: ReadonlyArray<ThreadCheckpointSummary>;
  readonly fileChanges: ReadonlyMap<RunId, ReadonlyArray<PaddockFileChange>>;
}

interface RunChanges {
  readonly ordinal: number;
  readonly changes: PaddockFileChange[];
  assistantMessageId: MessageId | null;
  completedAt: DateTime.Utc;
}

const SKIPPED_STATUSES: ReadonlySet<PaddockFileChange["status"]> = new Set([
  "failed",
  "cancelled",
  "interrupted",
]);

function lineCount(text: string | undefined): number {
  if (text === undefined || text.length === 0) return 0;
  const lines = text.split("\n").length;
  return text.endsWith("\n") ? lines - 1 : lines;
}

function changeCounts(change: PaddockFileChange): {
  readonly additions: number;
  readonly deletions: number;
} {
  if (change.diffStr !== undefined && change.diffStr.length > 0) {
    let additions = 0;
    let deletions = 0;
    for (const line of change.diffStr.split("\n")) {
      if (line.startsWith("+++") || line.startsWith("---")) continue;
      if (line.startsWith("+")) additions += 1;
      else if (line.startsWith("-")) deletions += 1;
    }
    return { additions, deletions };
  }
  return { additions: lineCount(change.newStr), deletions: lineCount(change.oldStr) };
}

/**
 * The files each Paddock turn changed, read from its file tool calls' input, in the shape of the
 * T3 per-turn checkpoint summaries the diff panel and the proactive diff opener read.
 */
export function paddockTurnChanges(
  items: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
): PaddockTurnChanges {
  const runs = new Map<RunId, RunChanges>();
  for (const { item } of items) {
    if (item.runId === null) continue;
    let run = runs.get(item.runId);
    if (run === undefined) {
      run = {
        ordinal: runs.size + 1,
        changes: [],
        assistantMessageId: null,
        completedAt: item.updatedAt,
      };
      runs.set(item.runId, run);
    }
    run.completedAt = DateTime.max(run.completedAt, item.updatedAt);
    if (item.type === "assistant_message") run.assistantMessageId = item.messageId;
    if (item.type === "file_change" && !SKIPPED_STATUSES.has(item.status)) run.changes.push(item);
  }

  const summaries: ThreadCheckpointSummary[] = [];
  const fileChanges = new Map<RunId, ReadonlyArray<PaddockFileChange>>();
  for (const [runId, run] of runs) {
    if (run.changes.length === 0) continue;
    fileChanges.set(runId, run.changes);
    const files = new Map<string, { additions: number; deletions: number }>();
    for (const change of run.changes) {
      const counts = changeCounts(change);
      const current = files.get(change.fileName) ?? { additions: 0, deletions: 0 };
      files.set(change.fileName, {
        additions: current.additions + counts.additions,
        deletions: current.deletions + counts.deletions,
      });
    }
    summaries.push({
      runId,
      checkpointTurnCount: run.ordinal,
      checkpointRef: CheckpointRef.make(`paddock-turn:${runId}`),
      status: "ready",
      files: [...files].map(([path, counts]) => ({ path, kind: "modified", ...counts })),
      assistantMessageId: run.assistantMessageId,
      completedAt: DateTime.formatIso(run.completedAt),
    });
  }
  return { summaries, fileChanges };
}
