import { paddockTurnChanges } from "@t3tools/client-runtime/paddock-turn-changes";
import {
  EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type OrchestrationV2TurnItem,
  RunId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";

import { buildReviewParsedDiff } from "./reviewModel";
import { useReviewSections } from "./useReviewSections";

const checkpointDiff = vi.hoisted(() => ({
  targets: [] as Array<{ readonly environmentId: string | null; readonly threadId: string | null }>,
}));

vi.mock("../../state/agentFiles", () => ({
  useAgentAccess: () => ({ canRead: true, canOperate: true, isPending: false, error: null }),
}));
vi.mock("../../state/queries", () => ({
  useCheckpointDiff: (target: (typeof checkpointDiff.targets)[number]) => {
    checkpointDiff.targets.push(target);
    return { data: null, error: null, isPending: false, refresh: () => {} };
  },
}));
vi.mock("../../state/query", () => ({
  useEnvironmentQuery: () => ({ data: null, error: null, isPending: false, refresh: () => {} }),
}));
vi.mock("../../state/review", async () => {
  const { Atom } = await import("effect/reactivity");
  const none = Atom.make([]);
  return {
    lastReviewGitSectionsAtom: () => none,
    reviewEnvironment: { diffPreview: () => null },
  };
});
vi.mock("../../state/vcs", () => ({ vcsEnvironment: { status: () => null } }));
vi.mock("../../state/use-thread-detail", () => ({ useSelectedThreadProjection: () => null }));
vi.mock("../../state/use-selected-thread-worktree", () => ({
  useSelectedThreadWorktree: () => ({ selectedThreadCwd: "/w" }),
}));
vi.mock("../../state/use-thread-selection", () => ({
  useThreadSelection: () => ({ selectedThreadProject: null }),
}));
vi.mock("./reviewState", () => ({ setReviewSelectedSectionId: () => {} }));

const at = DateTime.makeUnsafe("2026-12-15T00:00:00.000Z");

function fileChange(
  runId: string,
  itemId: string,
  change: Pick<
    Extract<OrchestrationV2TurnItem, { type: "file_change" }>,
    "fileName" | "oldStr" | "newStr" | "changes"
  >,
): OrchestrationV2ProjectedTurnItem {
  return {
    position: 0,
    visibility: "local",
    sourceThreadId: ThreadId.make("session"),
    sourceItemId: TurnItemId.make(itemId),
    item: {
      id: TurnItemId.make(itemId),
      threadId: ThreadId.make("session"),
      runId: RunId.make(runId),
      nodeId: null,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: 0,
      status: "completed",
      title: null,
      startedAt: at,
      completedAt: at,
      updatedAt: at,
      type: "file_change",
      ...change,
    },
  };
}

function renderSections(turns: ReturnType<typeof paddockTurnChanges>) {
  let sections: ReturnType<typeof useReviewSections>["reviewSections"] = [];
  function Consumer() {
    sections = useReviewSections({
      environmentId: EnvironmentId.make("agent"),
      threadId: ThreadId.make("session"),
      reviewCache: {
        threadKey: "agent:session",
        selectedSectionId: null,
        expandedFileIdsBySection: {},
        revealedLargeFileIdsBySection: {},
        viewedFileIdsBySection: {},
      },
      paddockTurns: turns,
    }).reviewSections;
    return null;
  }
  renderToStaticMarkup(<Consumer />);
  return sections;
}

it("shows one section per agent turn, with the files that turn's tool calls changed", () => {
  const turns = paddockTurnChanges(
    [
      fileChange("turn-1", "write-a", {
        fileName: "/w/src/a.ts",
        newStr: "one\n",
        changes: [{ operation: "add", path: "/w/src/a.ts" }],
      }),
      fileChange("turn-2", "edit-a", {
        fileName: "/w/src/a.ts",
        oldStr: "one\n",
        newStr: "two\n",
        changes: [{ operation: "update", path: "/w/src/a.ts" }],
      }),
      fileChange("turn-2", "write-readme", {
        fileName: "/w/README.md",
        newStr: "# Notes\n",
        changes: [{ operation: "add", path: "/w/README.md" }],
      }),
    ],
    null,
  );

  const sections = renderSections(turns);

  expect(
    sections.map((section) => {
      const parsed = buildReviewParsedDiff(section.diff, section.id);
      return {
        id: section.id,
        title: section.title,
        subtitle: section.subtitle,
        files: parsed.kind === "files" ? parsed.files.map((file) => file.path) : parsed.kind,
      };
    }),
  ).toEqual([
    {
      id: "turn:2",
      title: "Turn 2",
      subtitle: "2 files changed",
      files: ["src/a.ts", "README.md"],
    },
    { id: "turn:1", title: "Turn 1", subtitle: "1 file changed", files: ["src/a.ts"] },
  ]);
  expect(checkpointDiff.targets.every((target) => target.environmentId === null)).toBe(true);
});
