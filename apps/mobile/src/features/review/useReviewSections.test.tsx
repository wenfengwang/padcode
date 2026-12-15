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

import { applyReviewDiffMetadata, buildReviewParsedDiff } from "./reviewModel";
import { type PaddockReviewTurns, useReviewSections } from "./useReviewSections";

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
  useSelectedThreadWorktree: () => ({ selectedThreadCwd: null }),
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

function agentTurns(
  rows: ReadonlyArray<OrchestrationV2ProjectedTurnItem>,
  state: Partial<Omit<PaddockReviewTurns, "changes">> = {},
): PaddockReviewTurns {
  return {
    changes: paddockTurnChanges(rows, null),
    workspaceRoot: "/w",
    isLoading: false,
    error: null,
    ...state,
  };
}

function renderSections(turns: PaddockReviewTurns) {
  let result: ReturnType<typeof useReviewSections> | undefined;
  function Consumer() {
    result = useReviewSections({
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
    });
    return null;
  }
  renderToStaticMarkup(<Consumer />);
  return result!;
}

it("shows one section per agent turn, with its files named from the session's folder", () => {
  const turns = agentTurns([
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
  ]);

  const sections = renderSections(turns).reviewSections;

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

it("shows the size-limit notice for a turn whose only edit was cut for transport", () => {
  const { selectedSection } = renderSections(
    agentTurns([
      fileChange("turn-1", "edit-a", {
        fileName: "/w/src/a.ts",
        oldStr: "one\n",
        newStr: "two\n… output truncated for transport",
        changes: [{ operation: "update", path: "/w/src/a.ts" }],
      }),
    ]),
  );

  expect(selectedSection).toMatchObject({ id: "turn:1", truncated: true });
  expect(
    applyReviewDiffMetadata(
      buildReviewParsedDiff(selectedSection!.diff, selectedSection!.id),
      selectedSection,
    ),
  ).toEqual({
    kind: "empty",
    notice: "This preview exceeds the size limit. Changes shown are incomplete.",
  });
});

it("reports the session's turns loading, then the session's error, while it has none", () => {
  const loading = renderSections(agentTurns([], { isLoading: true }));
  expect(loading).toMatchObject({ selectedSection: null, isLoadingTurns: true, error: null });

  const failed = renderSections(agentTurns([], { error: "Connection lost" }));
  expect(failed).toMatchObject({
    selectedSection: null,
    isLoadingTurns: false,
    error: "Connection lost",
  });
});
