import {
  CheckpointRef,
  type MessageId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  type RunId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import type { ThreadCheckpointSummary } from "./state/threadCheckpoints.ts";
import { toolCallDiff } from "./toolCallDiff.ts";

export type PaddockFileChange = Extract<OrchestrationV2TurnItem, { type: "file_change" }>;

export interface PaddockTurnChanges {
  readonly summaries: ReadonlyArray<ThreadCheckpointSummary>;
  readonly fileChanges: ReadonlyMap<RunId, ReadonlyArray<PaddockFileChange>>;
  readonly items: ReadonlyMap<string, PaddockFileChange>;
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

export function paddockFileChangeKey(threadId: string, itemId: string): string {
  return `${threadId}\u0000${itemId}`;
}

function textLines(text: string | undefined): ReadonlyArray<string> {
  if (text === undefined || text.length === 0) return [];
  return (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n");
}

function textCounts(oldStr: string | undefined, newStr: string | undefined) {
  const before = textLines(oldStr);
  const after = textLines(newStr);
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) {
    start += 1;
  }
  let end = 0;
  while (
    end < before.length - start &&
    end < after.length - start &&
    before[before.length - 1 - end] === after[after.length - 1 - end]
  ) {
    end += 1;
  }
  return { additions: after.length - start - end, deletions: before.length - start - end };
}

function patchCounts(patch: string) {
  let additions = 0;
  let deletions = 0;
  let oldLeft = 0;
  let newLeft = 0;
  for (const line of patch.split("\n")) {
    const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
    if (hunk) {
      oldLeft = Number(hunk[1] ?? 1);
      newLeft = Number(hunk[2] ?? 1);
      continue;
    }
    if (line.startsWith("@@") || /^\*\*\* (Add|Update|Delete) File: /.test(line)) {
      oldLeft = Infinity;
      newLeft = Infinity;
      continue;
    }
    if (line.startsWith("*** ")) {
      oldLeft = 0;
      newLeft = 0;
      continue;
    }
    if (oldLeft <= 0 && newLeft <= 0) continue;
    if (line.startsWith("+")) {
      additions += 1;
      newLeft -= 1;
    } else if (line.startsWith("-")) {
      deletions += 1;
      oldLeft -= 1;
    } else if (!line.startsWith("\\")) {
      oldLeft -= 1;
      newLeft -= 1;
    }
  }
  return { additions, deletions };
}

function changeCounts(change: PaddockFileChange) {
  return change.diffStr ? patchCounts(change.diffStr) : textCounts(change.oldStr, change.newStr);
}

function patchSection(patch: string, path: string): string | null {
  const lines = patch.split("\n");
  let start = -1;
  for (let index = 0; index < lines.length; index += 1) {
    const header = /^\*\*\* (?:Add|Update|Delete) File: (.+)$/.exec(lines[index]!);
    if (header === null) continue;
    if (start !== -1) return lines.slice(start, index).join("\n");
    const name = header[1]!.trim();
    if (path === name || path.endsWith(`/${name}`)) start = index;
  }
  return start === -1 ? null : lines.slice(start).join("\n");
}

type FileChangeDetail = NonNullable<PaddockFileChange["changes"]>[number];

function fileCounts(change: PaddockFileChange, file: FileChangeDetail) {
  if ((change.changes?.length ?? 0) <= 1) return changeCounts(change);
  const section = change.diffStr
    ? (patchSection(change.diffStr, file.path) ??
      (file.oldPath ? patchSection(change.diffStr, file.oldPath) : null))
    : null;
  return section === null ? { additions: 0, deletions: 0 } : patchCounts(section);
}

function fileKind(file: FileChangeDetail): string {
  if (file.operation === "add") return "added";
  if (file.operation === "delete") return "deleted";
  return file.oldPath ? "renamed" : "modified";
}

/**
 * The files each settled Paddock turn changed, as its file tool calls' results report them, in the shape
 * of the T3 per-turn checkpoint summaries the diff panel and the proactive diff opener read, and
 * every file tool call by its source thread and item.
 */
export function paddockTurnChanges(
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  runningRunId: RunId | null,
): PaddockTurnChanges {
  const runs = new Map<RunId, RunChanges>();
  const items = new Map<string, PaddockFileChange>();
  for (const { item, sourceThreadId, sourceItemId } of rows) {
    if (item.type === "file_change")
      items.set(paddockFileChangeKey(sourceThreadId, sourceItemId), item);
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
    if (
      item.type === "file_change" &&
      !SKIPPED_STATUSES.has(item.status) &&
      (item.changes?.length ?? 0) > 0
    )
      run.changes.push(item);
  }

  const summaries: ThreadCheckpointSummary[] = [];
  const fileChanges = new Map<RunId, ReadonlyArray<PaddockFileChange>>();
  for (const [runId, run] of runs) {
    if (run.changes.length === 0 || runId === runningRunId) continue;
    fileChanges.set(runId, run.changes);
    const files = new Map<string, { kind: string; additions: number; deletions: number }>();
    for (const change of run.changes) {
      for (const file of change.changes ?? []) {
        const counts = fileCounts(change, file);
        const current = files.get(file.path) ?? {
          kind: fileKind(file),
          additions: 0,
          deletions: 0,
        };
        files.set(file.path, {
          kind: current.kind,
          additions: current.additions + counts.additions,
          deletions: current.deletions + counts.deletions,
        });
      }
    }
    summaries.push({
      runId,
      checkpointTurnCount: run.ordinal,
      checkpointRef: CheckpointRef.make(`paddock-turn:${runId}`),
      status: "ready",
      files: [...files].map(([path, file]) => ({ path, ...file })),
      assistantMessageId: run.assistantMessageId,
      completedAt: DateTime.formatIso(run.completedAt),
    });
  }
  return { summaries, fileChanges, items };
}

/** Equal for two readings with the same turn summaries and file tool calls at the same revisions. */
export function paddockTurnChangesKey(changes: PaddockTurnChanges): string {
  return JSON.stringify([
    changes.summaries,
    [...changes.items].map(([itemKey, change]) => [itemKey, change.updatedAt, change.status]),
  ]);
}

/**
 * A turn's file tool calls as one patch, each file once with its edits in the order the turn made
 * them, its headers naming files under `workspaceRoot` relative to it.
 */
export function paddockTurnPatch(
  changes: ReadonlyArray<PaddockFileChange>,
  workspaceRoot?: string,
): { readonly patch: string; readonly truncated: boolean } {
  const byFile = new Map<string, string[]>();
  let truncated = false;
  for (const change of changes) {
    const diff = toolCallDiff(
      change.changes?.[0]?.operation === "add" && change.oldStr === undefined
        ? { ...change, oldStr: "" }
        : change,
      workspaceRoot,
    );
    truncated ||= diff.truncated;
    const patch = diff.patch;
    if (!patch?.trim()) continue;
    const parts = byFile.get(change.fileName);
    const firstHunk = patch.indexOf("\n@@");
    const singleFile = (patch.match(/^\+\+\+ /gm) ?? []).length <= 1;
    if (parts === undefined) byFile.set(change.fileName, [patch.trimEnd()]);
    else parts.push((singleFile && firstHunk >= 0 ? patch.slice(firstHunk + 1) : patch).trimEnd());
  }
  return {
    patch:
      byFile.size === 0
        ? ""
        : `${[...byFile.values()].map((parts) => parts.join("\n")).join("\n")}\n`,
    truncated,
  };
}
