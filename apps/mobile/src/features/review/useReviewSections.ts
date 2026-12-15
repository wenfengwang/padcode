import { useAtomValue } from "@effect/atom-react";
import {
  revisionedQuery,
  workingTreeStatusRevision,
} from "@t3tools/client-runtime/state/revisionedQuery";
import { Atom } from "effect/reactivity";
import { useMemo } from "react";
import { msg, useMessages } from "gt-react-native";

import { paddockTurnPatch } from "@t3tools/client-runtime/paddock-turn-changes";
import { deriveThreadCheckpointSummaries } from "@t3tools/client-runtime/state/thread-checkpoints";
import type { EnvironmentId, ReviewDiffPreviewSource, ThreadId } from "@t3tools/contracts";

import { useAgentAccess } from "../../state/agentFiles";
import { useCheckpointDiff } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { lastReviewGitSectionsAtom, reviewEnvironment } from "../../state/review";
import { lastReviewTurnDiffsAtom, reviewTurnDiffText } from "../../state/reviewTurnDiffs";
import { useSelectedThreadProjection } from "../../state/use-thread-detail";
import { useThreadSelection } from "../../state/use-thread-selection";
import { vcsEnvironment } from "../../state/vcs";
import {
  buildReviewSectionItems,
  getReadyReviewCheckpoints,
  getReviewSectionIdForCheckpoint,
  resolveReviewSelectedSectionId,
  reviewTurnDiffsBySectionId,
  type ReviewGitSectionKind,
  type ReviewSectionItem,
} from "./reviewModel";
import { setReviewSelectedSectionId, type ReviewCacheForThread } from "./reviewState";
import type { PaddockReviewTurns } from "./usePaddockReviewTurns";

const NO_GIT_SECTIONS_ATOM = Atom.make<ReadonlyArray<ReviewDiffPreviewSource>>([]).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:review:git-sections:null"),
);
const NO_TURN_DIFFS_ATOM = Atom.make<Readonly<Record<number, string>>>({}).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:review:turn-diffs:null"),
);

export function useReviewSections(input: {
  readonly enabled?: boolean;
  readonly environmentId?: EnvironmentId;
  readonly threadId?: ThreadId;
  readonly cwd: string | null;
  readonly reviewCache: ReviewCacheForThread;
  readonly paddockTurns: PaddockReviewTurns | null;
}) {
  const { cwd, environmentId, paddockTurns, reviewCache, threadId } = input;
  const messages = useMessages();
  const enabled = input.enabled ?? true;
  const fileAccess = useAgentAccess(environmentId ?? null);
  const canReadFiles = fileAccess.canRead;
  const selectedThread = useSelectedThreadProjection();
  const { selectedThreadProject } = useThreadSelection();
  const diffPreviewQuery = (sourceKind: ReviewGitSectionKind) =>
    canReadFiles && enabled && environmentId !== undefined && cwd !== null
      ? reviewEnvironment.diffPreview({
          environmentId,
          input: { cwd, sourceKind },
        })
      : null;
  const gitStatus = useEnvironmentQuery(
    canReadFiles && enabled && environmentId !== undefined && cwd !== null
      ? vcsEnvironment.status({ environmentId, input: { cwd } })
      : null,
  );
  const workingTreeQuery = diffPreviewQuery("working-tree");
  const statusRevision = workingTreeStatusRevision(gitStatus.data);
  const workingTreePreview = useEnvironmentQuery(
    workingTreeQuery &&
      revisionedQuery(
        workingTreeQuery,
        null,
        statusRevision === undefined ? {} : { detail: statusRevision },
      ),
  );
  const branchPreview = useEnvironmentQuery(diffPreviewQuery("branch-range"));
  const lastGitSections = useAtomValue(
    environmentId !== undefined && cwd !== null
      ? lastReviewGitSectionsAtom(environmentId, cwd)
      : NO_GIT_SECTIONS_ATOM,
  );

  const gitSections = (
    [
      ["working-tree", workingTreePreview],
      ["branch-range", branchPreview],
    ] as const
  ).flatMap(([kind, preview]) =>
    (preview.data?.incomplete
      ? lastGitSections
      : (preview.data?.sources ?? lastGitSections)
    ).filter((source) => source.kind === kind),
  );

  const lastTurnDiffs = useAtomValue(
    environmentId !== undefined && threadId !== undefined
      ? lastReviewTurnDiffsAtom(environmentId, threadId)
      : NO_TURN_DIFFS_ATOM,
  );

  const turnChanges = paddockTurns?.changes ?? null;
  const readyCheckpoints = getReadyReviewCheckpoints(
    turnChanges?.summaries ??
      (selectedThread === null ? [] : deriveThreadCheckpointSummaries(selectedThread.projection)),
  );
  const paddockTurnPatches = useMemo(
    () =>
      turnChanges === null
        ? null
        : new Map(
            turnChanges.summaries.map((summary) => [
              getReviewSectionIdForCheckpoint(summary),
              paddockTurnPatch(turnChanges.fileChanges.get(summary.runId) ?? [], cwd ?? undefined),
            ]),
          ),
    [turnChanges, cwd],
  );
  const checkpointBySectionId = new Map(
    readyCheckpoints.map((checkpoint) => [getReviewSectionIdForCheckpoint(checkpoint), checkpoint]),
  );
  // Turns show their last answered diff; the active turn's live query below overrides it.
  // Section ids and the selection do not depend on the live query, so they are resolved first.
  const cachedSections = buildReviewSectionItems({
    checkpoints: readyCheckpoints,
    gitSections: canReadFiles || fileAccess.isPending ? gitSections : [],
    turnDiffById:
      paddockTurnPatches === null
        ? reviewTurnDiffsBySectionId(readyCheckpoints, lastTurnDiffs)
        : Object.fromEntries(
            [...paddockTurnPatches].map(([sectionId, { patch }]) => [sectionId, patch]),
          ),
    gitSectionStates: {
      "working-tree": gitSectionState(fileAccess.isPending, workingTreePreview),
      "branch-range": gitSectionState(fileAccess.isPending, branchPreview),
    },
    ...(selectedThreadProject ? { rootName: selectedThreadProject.title } : {}),
    resolve: messages,
  });
  const selectedSectionId = resolveReviewSelectedSectionId(
    cachedSections,
    reviewCache.selectedSectionId,
  );

  const selectedCheckpoint =
    selectedSectionId === null ? undefined : checkpointBySectionId.get(selectedSectionId);
  const activeCheckpoint = selectedCheckpoint ?? readyCheckpoints[0] ?? null;
  const activeSectionId = activeCheckpoint
    ? getReviewSectionIdForCheckpoint(activeCheckpoint)
    : null;
  const readsCheckpointDiff = enabled && paddockTurns === null;
  const activeTurnDiff = useCheckpointDiff({
    environmentId: readsCheckpointDiff ? (environmentId ?? null) : null,
    threadId: readsCheckpointDiff ? (threadId ?? null) : null,
    fromTurnCount:
      readsCheckpointDiff && activeCheckpoint
        ? Math.max(0, activeCheckpoint.checkpointTurnCount - 1)
        : null,
    toTurnCount: readsCheckpointDiff ? (activeCheckpoint?.checkpointTurnCount ?? null) : null,
    ignoreWhitespace: false,
  });
  const activeTurnDiffData = activeTurnDiff.data;
  const activeTurnDiffText = useMemo(
    () => (activeTurnDiffData == null ? null : reviewTurnDiffText(activeTurnDiffData)),
    [activeTurnDiffData],
  );

  const reviewSections = cachedSections.map((section): ReviewSectionItem => {
    if (section.kind === "turn") {
      if (paddockTurnPatches !== null) {
        return { ...section, truncated: paddockTurnPatches.get(section.id)?.truncated === true };
      }
      return section.id === activeSectionId
        ? {
            ...section,
            diff: activeTurnDiffText ?? section.diff,
            isLoading: activeTurnDiff.isPending,
          }
        : section;
    }
    // Keep the selected section while its grant loads, without displaying cached host files.
    return fileAccess.isPending ? { ...section, diff: null, isLoading: true } : section;
  });
  const selectedSection =
    reviewSections.find((section) => section.id === selectedSectionId) ?? null;

  const selectedGitPreview =
    selectedSection?.kind === "working-tree"
      ? workingTreePreview
      : selectedSection?.kind === "branch-range"
        ? branchPreview
        : null;

  const refreshSelectedSection = async () => {
    if (paddockTurns !== null && paddockTurns.error !== null) paddockTurns.reconnect();
    if (!enabled) {
      return;
    }
    if (selectedSection?.kind === "turn") {
      activeTurnDiff.refresh();
      return;
    }
    if (selectedGitPreview) {
      selectedGitPreview.refresh();
    } else {
      workingTreePreview.refresh();
      branchPreview.refresh();
    }
  };

  const selectSection = (sectionId: string) => {
    if (reviewCache.threadKey) {
      setReviewSelectedSectionId(reviewCache.threadKey, sectionId);
    }
  };

  return {
    error:
      (selectedSection === null
        ? (paddockTurns?.error ?? null)
        : selectedSection.kind === "turn"
          ? activeTurnDiff.error
          : (selectedGitPreview?.error ?? null)) ??
      (selectedSection === null && !fileAccess.isPending && !canReadFiles
        ? (fileAccess.error ?? messages(msg("This connection cannot read local diffs.")))
        : null),
    isSelectedSectionPending:
      selectedSection?.kind === "turn"
        ? activeTurnDiff.isPending
        : (selectedGitPreview?.isPending ?? false),
    isLoadingTurns: paddockTurns?.isLoading === true,
    reviewSections,
    selectedSection,
    refreshSelectedSection,
    selectSection,
  };
}

function gitSectionState(
  isFileAccessPending: boolean,
  preview: { readonly isPending: boolean; readonly error: string | null },
) {
  if (isFileAccessPending || preview.isPending) return "loading";
  return preview.error === null ? null : "failed";
}
