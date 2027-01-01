import { RegistryContext } from "@effect/atom-react";
import { scopeProjectRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  paddockFileChangeKey,
  paddockTurnChanges,
} from "@t3tools/client-runtime/paddock-turn-changes";
import {
  DEFAULT_CLIENT_SETTINGS,
  EnvironmentId,
  CheckpointRef,
  ProjectId,
  RunId,
  ThreadId,
  TurnItemId,
  type AssetResource,
  type ClientSettings,
  type ReviewBranchCommitsResult,
  type ReviewDiffPreviewResult,
  type ReviewDiffPreviewSource,
  type ScopedThreadRef,
  type VcsListRefsResult,
  type VcsStatusResult,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { use } from "react";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, render } from "../../test/render";
import { makeThreadFixture } from "~/test-fixtures";

type ResultAtom<A> = Atom.Atom<AsyncResult.AsyncResult<A, Error>>;

const state = vi.hoisted(() => ({
  thread: null as ReturnType<typeof makeThreadFixture> | null,
  threadRef: null as ScopedThreadRef | null,
  previews: new Map<string | null, ResultAtom<ReviewDiffPreviewResult>>(),
  patch: null as unknown as ResultAtom<ReviewDiffPreviewSource>,
  diffFilesCollapsed: false,
  project: { workspaceRoot: "/project", repositoryIdentity: null } as {
    workspaceRoot: string;
    repositoryIdentity: { rootPath: string } | null;
    trackedFolders?: ReadonlyArray<unknown>;
  },
  config: null as unknown as Atom.Atom<null>,
  status: null as unknown as ResultAtom<VcsStatusResult>,
  statusByCwd: new Map<string, ResultAtom<VcsStatusResult>>(),
  taskFolder: null as ResultAtom<unknown> | null,
  projection: null as unknown,
  repositories: null as ResultAtom<unknown> | null,
  localRefs: null as unknown as ResultAtom<VcsListRefsResult>,
  remoteRefs: null as unknown as ResultAtom<VcsListRefsResult>,
  commits: null as unknown as ResultAtom<ReviewBranchCommitsResult>,
  timeline: {
    segments: [],
    openTurnId: null,
    loading: false,
    loadingMore: false,
    hasMore: false,
    error: null as string | null,
    loadMore: vi.fn(async () => {}),
  },
  turnChanges: {
    summaries: [] as unknown[],
    fileChanges: new Map<unknown, unknown[]>(),
    items: new Map<string, unknown>(),
  },
}));

const { TimelineContext } = await vi.hoisted(async () => {
  const { createContext } = await import("react");
  return { TimelineContext: createContext<unknown>(null) };
});

vi.mock("~/state/server", () => ({
  serverEnvironment: { configValueAtom: () => state.config },
}));
vi.mock("~/state/review", () => ({
  reviewEnvironment: {
    diffPreview: ({ input }: { input: { baseRef?: string } }) =>
      state.previews.get(input.baseRef ?? null)!,
    branchCommits: () => state.commits,
    diffFilePatch: () => state.patch,
    diffFileContents: {},
  },
}));
vi.mock("~/state/vcs", () => ({
  vcsEnvironment: {
    status: ({ input }: { input: { cwd: string } }) =>
      state.statusByCwd.get(input.cwd) ?? state.status,
    listRefs: ({ input }: { input: { refKind: "local" | "remote" } }) =>
      input.refKind === "local" ? state.localRefs : state.remoteRefs,
  },
}));
vi.mock("~/state/entities", () => ({
  useProject: () => state.project,
  useQuietThreadProjection: () => state.projection,
}));
vi.mock("~/state/filesystem", () => ({
  useFilesystemReadAccess: () => ({ canReadFiles: true, isPending: false, error: null }),
  filesystemEnvironment: { taskFolder: () => state.taskFolder },
}));
vi.mock("~/hooks/useThreadRouteTarget", () => ({ useThreadRouteRef: () => state.threadRef }));
vi.mock("~/hooks/useSettings", () => ({
  useClientSettings: (select: (settings: ClientSettings) => unknown) =>
    select({ ...DEFAULT_CLIENT_SETTINGS, diffFilesCollapsed: state.diffFilesCollapsed }),
  updateClientSettings: async () => {},
}));
vi.mock("~/hooks/useTheme", () => ({
  useRenderedAppearance: () => "dark",
  getRenderedAppearance: () => "dark",
  subscribeRenderedAppearance: () => () => {},
}));
vi.mock("~/state/queries", () => ({
  useDebouncedValue: <A,>(value: A) => value,
}));
vi.mock("~/state/agentFiles", () => ({
  listAgentRepositories: () => state.repositories,
  useAgentFilesRevision: () => "files:1",
  useAgentFilesAccess: () => ({
    canReadFiles: true,
    canWriteFiles: true,
    isPending: false,
    error: null,
  }),
}));
vi.mock("~/state/paddockThread", () => ({
  usePaddockThread: () =>
    state.thread === null
      ? null
      : {
          shell: state.thread,
          session: { cwd: state.thread.worktreePath ?? state.project.workspaceRoot },
        },
  usePaddockThreadTimeline: () => use(TimelineContext) ?? state.timeline,
  usePaddockTurnChanges: () => ({ ...paddockTurnChanges(state.timeline), ...state.turnChanges }),
}));
vi.mock("~/state/use-atom-command", () => ({ useAtomCommand: () => async () => {} }));
vi.mock("~/browser/useOpenLink", () => ({ useOpenLink: () => async () => {} }));
vi.mock("./diffs/DiffCommentAnnotation", () => ({ DiffCommentAnnotation: () => null }));
vi.mock(import("~/assets/assetUrls"), async (original) => ({
  ...(await original()),
  useAssetUrlState: (
    environmentId: EnvironmentId | null,
    resource: AssetResource | null,
    revision?: string | null,
  ) => {
    const valid =
      environmentId === EnvironmentId.make("environment") &&
      resource !== null &&
      (resource._tag === "draft-workspace-file"
        ? resource.cwd === cwd && resource.path.startsWith(`${cwd}/`)
        : (resource._tag === "workspace-file" || resource._tag === "media-file") &&
          state.thread !== null &&
          resource.threadId === state.thread.id &&
          resource.path.startsWith(`${cwd}/`));
    if (!valid) {
      return { state: { _tag: "Failure" as const }, retry: () => {} };
    }
    return {
      state: {
        _tag: "Success" as const,
        url: `data:image/gif;base64,R0lGODlhAQABAIAAAP///wAAACH5BAEAAAAALAAAAAABAAEAAAICRAEAOw==#${revision ?? ""}`,
        expiresAt: Number.MAX_SAFE_INTEGER,
      },
      retry: () => {},
    };
  },
}));
vi.mock("./diffs/DiffFileTree", () => ({ DiffFileTree: () => null }));
vi.mock("./DiffFilePathCopyButton", () => ({ DiffFilePathCopyButton: () => null }));

import DiffPanel from "./DiffPanel";

import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { useDiffPanelSessionStore, useDiffPanelStore } from "~/diffPanelStore";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";

const turnSummary = (runId: string, checkpointTurnCount = 1) => ({
  runId: RunId.make(runId),
  checkpointTurnCount,
  checkpointRef: CheckpointRef.make(`paddock-turn:${runId}`),
  status: "ready",
  files: [],
  assistantMessageId: null,
  completedAt: "2026-01-01T00:00:00Z",
});

const cwd = "/project-worktree";
const errorMessage = "Could not find a common commit between 'origin/orphan' and HEAD.";

function preview(): ReviewDiffPreviewResult {
  return {
    cwd,
    generatedAt: DateTime.makeUnsafe("2026-10-30T00:00:00Z"),
    sources: [
      {
        id: "branch",
        kind: "branch-range",
        title: "Changes",
        baseRef: "main",
        headRef: "dev",
        diff: "",
        diffHash: "empty",
        truncated: false,
        patchesDeferred: true,
        files: [],
      },
    ],
  };
}

function setup(failedBaseRef: string | null) {
  const reset = () => {
    useDiffPanelStore.setState({
      byThreadKey: {},
      branchBaseRefByThreadKey: {},
      gitRepositoryPathByThreadKey: {},
    });
    useDiffPanelSessionStore.setState({
      collapsedFileKeysByScopeKey: {},
      knownFileKeysByScopeKey: {},
    });
    useRightPanelStore.setState({ byThreadKey: {}, threadPanelVisibilityByThreadKey: {} });
    useComposerDraftStore.setState({
      draftsByThreadKey: {},
      draftThreadsByThreadKey: {},
      logicalProjectDraftThreadKeyByLogicalProjectKey: {},
    });
  };
  reset();
  state.diffFilesCollapsed = false;
  state.project = { workspaceRoot: "/project", repositoryIdentity: null };
  state.statusByCwd.clear();
  state.taskFolder = null;
  state.projection = null;
  state.repositories = null;
  state.timeline = {
    ...state.timeline,
    hasMore: false,
    loadingMore: false,
    error: null,
    loadMore: vi.fn(async () => {}),
  };
  state.turnChanges = { summaries: [], fileChanges: new Map(), items: new Map() };
  const patch = Atom.make<AsyncResult.AsyncResult<ReviewDiffPreviewSource, Error>>(
    AsyncResult.initial(),
  );
  state.patch = patch;
  state.threadRef = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
  };
  state.thread = makeThreadFixture({
    ...state.threadRef,
    id: state.threadRef.threadId,
    projectId: ProjectId.make("project"),
    branch: "dev",
    worktreePath: cwd,
  });
  state.previews.clear();
  state.previews.set(null, Atom.make(AsyncResult.success(preview())));
  state.previews.set("main", Atom.make(AsyncResult.success(preview())));
  state.previews.set(failedBaseRef, Atom.make(AsyncResult.fail(new Error(errorMessage))));
  state.config = Atom.make(null);
  state.status = Atom.make(
    AsyncResult.success({
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "dev",
      hasWorkingTreeChanges: false,
      workingTree: { rootPath: cwd, files: [], insertions: 0, deletions: 0 },
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    }),
  );
  const refs = (names: string[], isRemote: boolean): VcsListRefsResult => ({
    isRepo: true,
    hasPrimaryRemote: true,
    nextCursor: null,
    totalCount: names.length,
    refs: names.map((name) => ({
      name,
      isRemote,
      ...(isRemote ? { remoteName: "origin" } : {}),
      current: name === "dev",
      isDefault: name === "main",
      worktreePath: null,
    })),
  });
  state.localRefs = Atom.make(AsyncResult.success(refs(["dev", "main"], false)));
  state.remoteRefs = Atom.make(AsyncResult.success(refs(["origin/orphan"], true)));
  state.commits = Atom.make(AsyncResult.success({ commits: [], truncated: false }));
  useDiffPanelStore.getState().selectBranchBaseRef(state.threadRef, failedBaseRef);
  const registry = AtomRegistry.make();
  return {
    registry,
    patch,
    threadRef: state.threadRef,
    [Symbol.dispose]() {
      registry.dispose();
      reset();
    },
  };
}

it.each([
  {
    name: "a saved unrelated branch",
    failedBaseRef: "origin/orphan",
    recovery: "Automatic",
    baseRef: null,
  },
  {
    name: "an automatic base with unrelated history",
    failedBaseRef: null,
    recovery: "main",
    baseRef: "main",
  },
])(
  "recovers from $name without leaving the diff panel",
  async ({ failedBaseRef, recovery, baseRef }) => {
    using context = setup(failedBaseRef);
    await using screen = await render(
      <RegistryContext.Provider value={context.registry}>
        <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
      </RegistryContext.Provider>,
    );
    await expect.element(screen.getByText(errorMessage, { exact: true })).toBeVisible();
    const selector = screen.getByRole("combobox", { name: /Change comparison target/ });
    await vi.waitFor(() => expect(selector.query()).not.toBeNull());
    await userEvent.click(selector);
    await expect.element(page.getByRole("option", { name: "main", exact: true })).toBeVisible();
    await userEvent.click(page.getByRole("option", { name: recovery, exact: true }));
    await expect.element(screen.getByText("No net changes in this selection.")).toBeVisible();
    await expect.element(screen.getByText(errorMessage, { exact: true })).not.toBeInTheDocument();
    const key = scopedThreadKey(context.threadRef);
    await vi.waitFor(() => {
      expect(useDiffPanelStore.getState().byThreadKey[key]).toEqual({ kind: "branch", baseRef });
      expect(useDiffPanelStore.getState().branchBaseRefByThreadKey[key]).toBe(baseRef);
    });
  },
);

it("opens a repository-relative file from a nested project without a remote", async () => {
  using context = setup("origin/orphan");
  state.thread = { ...state.thread!, worktreePath: null };
  const path = "project/back\\slash.txt";
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    files: [{ path, previousPath: null, additions: 1, deletions: 0 }],
  };
  state.previews.set("main", Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
  state.status = Atom.make(
    AsyncResult.success({
      ...AsyncResult.getOrElse(context.registry.get(state.status), () => {
        throw new Error("Missing status");
      }),
      workingTree: { rootPath: "/", files: [], insertions: 0, deletions: 0 },
    }),
  );
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByText(path, { exact: true }));
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, context.threadRef),
  ).toMatchObject({ activeSurfaceId: "file:back\\slash.txt" });
});

// The file panel reads below the thread's folder; anything else does not open.
it.each([
  { repository: `${cwd}/api`, surface: "file:api/notes.txt" },
  { repository: `${cwd}/~`, surface: null },
  { repository: `${cwd}/api\\..`, surface: null },
  { repository: `${cwd}/a:repo`, surface: null },
  { repository: "/elsewhere/api", surface: null },
])("opens a selected repository's changed file at $repository", async ({ repository, surface }) => {
  using context = setup(null);
  const path = "notes.txt";
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    kind: "working-tree" as const,
    files: [{ path, previousPath: null, additions: 1, deletions: 0 }],
  };
  state.previews.set(null, Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
  const threadFolderStatus = AsyncResult.getOrThrow(context.registry.get(state.status));
  state.status = Atom.make(AsyncResult.success({ ...threadFolderStatus, isRepo: false }));
  state.project = { ...state.project, trackedFolders: [{}] };
  state.taskFolder = Atom.make(
    AsyncResult.success({
      taskFolder: {
        root: cwd,
        repositories: [{ repositoryPath: repository, name: "api", worktreePath: repository }],
      },
    }),
  );
  useDiffPanelStore.getState().selectGitScope(context.threadRef, "unstaged");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
      </div>
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByText(path, { exact: true }));
  const { activeSurfaceId } = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    context.threadRef,
  );
  expect(activeSurfaceId?.startsWith("file:") ? activeSurfaceId : null).toBe(surface);
});

// A repository the picker selects in a plain task folder has a status of its own.
it.each([
  { checkout: "the thread folder", repository: null },
  { checkout: "a selected repository", repository: `${cwd}/api` },
])("rereads the Uncommitted list after the Git menu commits $checkout", async ({ repository }) => {
  using context = setup(null);
  const path = "committed.txt";
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    kind: "working-tree" as const,
    files: [{ path, previousPath: null, additions: 1, deletions: 0 }],
  };
  let reads = 0;
  state.previews.set(
    null,
    Atom.readable(() => {
      reads += 1;
      return AsyncResult.success({ ...metadata, sources: [source] });
    }),
  );
  const dirty = (insertions: number) =>
    AsyncResult.success({
      isRepo: true,
      hasPrimaryRemote: true,
      isDefaultRef: false,
      refName: "dev",
      hasWorkingTreeChanges: insertions > 0,
      workingTree: { rootPath: cwd, files: [], insertions, deletions: 0 },
      hasUpstream: true,
      aheadCount: 0,
      behindCount: 0,
      pr: null,
    });
  const status = Atom.make(dirty(1));
  if (repository === null) {
    state.status = status;
  } else {
    state.status = Atom.make(
      AsyncResult.success({
        ...AsyncResult.getOrThrow(dirty(0)),
        isRepo: false,
        refName: null,
        workingTree: { files: [], insertions: 0, deletions: 0 },
      }),
    );
    state.statusByCwd.set(repository, status);
    state.project = { ...state.project, trackedFolders: [{}] };
    state.taskFolder = Atom.make(
      AsyncResult.success({
        taskFolder: {
          root: cwd,
          repositories: [{ repositoryPath: repository, name: "api", worktreePath: repository }],
        },
      }),
    );
  }
  useDiffPanelStore.getState().selectGitScope(context.threadRef, "unstaged");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
      </div>
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText(path, { exact: true })).toBeVisible();
  const readsBeforeCommit = reads;
  // The commit leaves nothing uncommitted, and status says so.
  context.registry.set(status, dirty(0));
  await vi.waitFor(() => expect(reads).toBeGreaterThan(readsBeforeCommit));
});

it("explains a branch diff whose only changes are hidden test files", async () => {
  using context = setup("origin/orphan");
  using _hideTestFiles = {
    [Symbol.dispose]() {
      window.localStorage.removeItem("t3code.diffHideTestFiles");
    },
  };
  const path = "math.test.ts";
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    files: [{ path, previousPath: null, additions: 1, deletions: 0 }],
  };
  state.previews.set("main", Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
      </div>
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText(path, { exact: true })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Hide test files", exact: true }));
  await expect.element(screen.getByText(path, { exact: true })).not.toBeInTheDocument();
  await expect.element(screen.getByText("1 test file hidden", { exact: true })).toBeVisible();
  await userEvent.click(screen.getByRole("button", { name: "Show test files", exact: true }));
  await expect.element(screen.getByText(path, { exact: true })).toBeVisible();
});

it.each([false, true])(
  "expands an unloaded file on the first click with default collapse %s",
  async (collapsed) => {
    using context = setup("origin/orphan");
    state.diffFilesCollapsed = collapsed;
    const path = `pending-${collapsed}.txt`;
    const metadata = preview();
    const source = {
      ...metadata.sources[0]!,
      files: [{ path, previousPath: null, additions: 1, deletions: 1 }],
    };
    state.previews.set("main", Atom.make(AsyncResult.success({ ...metadata, sources: [source] })));
    useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
    await using screen = await render(
      <RegistryContext.Provider value={context.registry}>
        <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
          <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
        </div>
      </RegistryContext.Provider>,
    );
    const toggle = screen.getByRole("button", { name: `Expand ${path}`, exact: true });
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
    await userEvent.click(toggle);
    await act(() =>
      context.registry.set(
        context.patch,
        AsyncResult.success({
          ...source,
          diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+after\n`,
        }),
      ),
    );
    const loadedToggle = screen.getByRole("button", { name: `Collapse ${path}`, exact: true });
    await expect.element(loadedToggle).toHaveAttribute("aria-expanded", "true");
    await expect.element(screen.getByText("after", { exact: true })).toBeVisible();
    await userEvent.click(loadedToggle);
    await expect.element(toggle).toHaveAttribute("aria-expanded", "false");
  },
);

it("keeps a file that appears later collapsed after another one was expanded", async () => {
  using context = setup("origin/orphan");
  state.diffFilesCollapsed = true;
  const metadata = preview();
  const stat = (path: string) => ({ path, previousPath: null, additions: 1, deletions: 1 });
  const diff = (path: string) =>
    `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1 @@\n-before\n+after\n`;
  const source = { ...metadata.sources[0]!, files: [stat("first.txt")], diff: diff("first.txt") };
  const previewAtom = Atom.make(
    AsyncResult.success({ ...metadata, sources: [{ ...source, patchesDeferred: false }] }),
  );
  state.previews.set("main", previewAtom);
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
      </div>
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByRole("button", { name: "Expand first.txt", exact: true }));
  await act(() =>
    context.registry.set(
      previewAtom,
      AsyncResult.success({
        ...metadata,
        sources: [
          {
            ...source,
            patchesDeferred: false,
            files: [stat("first.txt"), stat("second.txt")],
            diff: diff("first.txt") + diff("second.txt"),
          },
        ],
      }),
    ),
  );
  await expect
    .element(screen.getByRole("button", { name: "Expand second.txt", exact: true }))
    .toHaveAttribute("aria-expanded", "false");
});

it.each([
  { label: "an existing thread", draft: false, path: "changed.png" },
  { label: "a new thread", draft: true, path: "draft-changed.png" },
])("previews a changed image on $label when its file row is expanded", async ({ draft, path }) => {
  using context = setup("origin/orphan");
  let composerDraftTarget: ScopedThreadRef | DraftId = context.threadRef;
  if (draft) {
    state.threadRef = null;
    state.thread = null;
    const draftId = DraftId.make("draft-image-preview");
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(
        scopeProjectRef(context.threadRef.environmentId, ProjectId.make("project")),
        draftId,
        { threadId: context.threadRef.threadId, worktreePath: cwd },
      );
    composerDraftTarget = draftId;
  }
  const metadata = preview();
  const source = {
    ...metadata.sources[0]!,
    files: [{ path, previousPath: null, additions: 0, deletions: 0 }],
  };
  const previewAtom = Atom.make(
    AsyncResult.success({ ...metadata, sources: [source] }, { timestamp: 1 }),
  );
  state.previews.set("main", previewAtom);
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel composerDraftTarget={composerDraftTarget} workspaceMutationId={null} visible />
      </div>
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByRole("button", { name: `Expand ${path}`, exact: true }));
  await act(() =>
    context.registry.set(
      context.patch,
      AsyncResult.success({
        ...source,
        diff: `diff --git a/${path} b/${path}\nindex 19fc4a5..fd0af9e 100644\nBinary files a/${path} and b/${path} differ\n`,
      }),
    ),
  );
  await expect
    .element(screen.getByRole("button", { name: `Collapse ${path}`, exact: true }))
    .toHaveAttribute("aria-expanded", "true");
  const image = screen.getByRole("img", { name: path });
  await expect.element(image).toBeVisible();
  const firstSrc = image.element().getAttribute("src") ?? "";

  // Replacing a binary file keeps the diff metadata identical; a refetch must still re-read it.
  await act(() =>
    context.registry.set(
      previewAtom,
      AsyncResult.success({ ...metadata, sources: [source] }, { timestamp: 2 }),
    ),
  );
  await expect.element(image).not.toHaveAttribute("src", firstSrc);
});

it.each(["found", "missing", "reselected"])(
  "keeps a saved turn outside the first page until it is %s",
  async (outcome) => {
    using context = setup("origin/orphan");
    const key = scopedThreadKey(context.threadRef);
    const saved = turnSummary("saved", 12);
    const latest = turnSummary("latest", 44);
    const edit = (fileName: string) => [
      { type: "file_change", status: "completed", fileName, oldStr: "a\n", newStr: "b\n" },
    ];
    state.timeline.hasMore = true;
    state.turnChanges.summaries = [latest];
    state.turnChanges.fileChanges.set(latest.runId, edit("latest.ts"));
    useDiffPanelStore.getState().selectTurn(context.threadRef, saved.runId, "saved.ts");
    const selection = () => useDiffPanelStore.getState().byThreadKey[key];
    const original = selection();
    const panel = () => (
      <RegistryContext.Provider value={context.registry}>
        <TimelineContext value={{ ...state.timeline }}>
          <div className="flex h-[600px] flex-col">
            <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
          </div>
        </TimelineContext>
      </RegistryContext.Provider>
    );
    await using screen = await render(panel());
    await act(async () => {
      await useDiffPanelStore.persist.rehydrate();
    });
    expect(selection()).toEqual(original);
    await expect.element(screen.getByText("latest.ts", { exact: true })).not.toBeInTheDocument();

    expect(state.timeline.loadMore).not.toHaveBeenCalled();
    if (outcome === "reselected") {
      await userEvent.click(screen.getByRole("button", { name: "Turn", exact: true }));
      await userEvent.click(page.getByRole("menuitemradio", { name: "Latest turn" }));
    } else {
      await userEvent.click(screen.getByRole("button", { name: "Load earlier turns" }));
      expect(state.timeline.loadMore).toHaveBeenCalledOnce();
      if (outcome === "found") {
        state.timeline.error = "offline";
        await screen.rerender(panel());
        expect(selection()).toEqual(original);
        await userEvent.click(screen.getByRole("button", { name: "Retry" }));
        expect(state.timeline.loadMore).toHaveBeenCalledTimes(2);
        state.timeline.error = null;
      }
    }
    if (outcome !== "missing") {
      state.turnChanges = {
        ...state.turnChanges,
        summaries: [saved, latest],
        fileChanges: new Map(state.turnChanges.fileChanges).set(saved.runId, edit("saved.ts")),
      };
    } else {
      state.timeline.hasMore = false;
    }
    await screen.rerender(panel());
    const expected = outcome === "found" ? saved : latest;
    await expect
      .element(screen.getByText(`${expected.runId}.ts`, { exact: true }).first())
      .toBeVisible();
    expect(selection()).toMatchObject({ kind: "turn", turnId: expected.runId });
    if (outcome === "found") expect(selection()).toEqual(original);
  },
);

/** A plain folder's 45-turn thread, its newest turns loaded, with `edits` naming a turn's file. */
function setupPlainFolder(input: {
  readonly edits: Readonly<Record<number, string>>;
  readonly repositories?: ReadonlyArray<string>;
  readonly worktreePath?: string;
}) {
  const context = setup("origin/orphan");
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, null);
  const folder = input.worktreePath ?? "/project";
  const load = (turns: number) => {
    state.timeline.hasMore = turns < 45;
    state.projection = {
      projection: {
        checkpoints: [],
        checkpointScopes: [],
        visibleTurnItems: Array.from({ length: turns }, (_, index) => 46 - turns + index).flatMap(
          (turn) => {
            const path = input.edits[turn];
            return path === undefined
              ? []
              : [{ item: { type: "file_change", status: "completed", changes: [{ path }] } }];
          },
        ),
      },
    };
  };
  state.thread = { ...state.thread!, worktreePath: input.worktreePath ?? null };
  state.status = Atom.make(
    AsyncResult.success({
      ...AsyncResult.getOrThrow(context.registry.get(state.status)),
      isRepo: false,
    }),
  );
  state.repositories = Atom.make(
    AsyncResult.success({
      folders: (input.repositories ?? ["a", "b"]).map((name) => ({
        path: `${folder}/${name}`,
        name,
        state: "git",
      })),
    }),
  );
  load(20);
  const panel = () => (
    <RegistryContext.Provider value={context.registry}>
      <TimelineContext value={{ ...state.timeline }}>
        <div className="flex h-[600px] w-[360px] flex-col">
          <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
        </div>
      </TimelineContext>
    </RegistryContext.Provider>
  );
  return { ...context, load, panel };
}
const loadedTurnsNotice =
  "Only the loaded part of this conversation was checked for changed repositories.";
const repositoryPicker = (name: string) =>
  page.getByRole("button", { name: `Repository: ${name}`, exact: true });

it("asks for a repository until the loaded turns name the one changed", async () => {
  using context = setupPlainFolder({ edits: { 5: "b/file.ts" } });
  await using screen = await render(context.panel());
  await expect.element(repositoryPicker("Select a repository")).toBeVisible();
  await expect.element(screen.getByText(loadedTurnsNotice)).toBeVisible();
  await expect
    .element(screen.getByText("No net changes in this selection."))
    .not.toBeInTheDocument();
  expect(state.timeline.loadMore).not.toHaveBeenCalled();

  await userEvent.click(screen.getByRole("button", { name: "Load earlier turns" }));
  expect(state.timeline.loadMore).toHaveBeenCalledOnce();
  state.timeline.loadingMore = true;
  await screen.rerender(context.panel());
  await expect
    .element(screen.getByRole("button", { name: "Loading earlier turns…" }))
    .toBeDisabled();
  state.timeline.loadingMore = false;
  context.load(40);
  await screen.rerender(context.panel());
  await expect.element(repositoryPicker("Select a repository")).toBeVisible();

  context.load(45);
  await screen.rerender(context.panel());
  await expect.element(repositoryPicker("b")).toBeVisible();
  await expect.element(screen.getByText(loadedTurnsNotice)).not.toBeInTheDocument();
  expect(state.timeline.loadMore).toHaveBeenCalledOnce();
});

it("says earlier turns were not checked when a loaded one names a repository", async () => {
  using context = setupPlainFolder({ edits: { 5: "b/file.ts", 41: "a/file.ts" } });
  await using screen = await render(context.panel());
  await expect.element(repositoryPicker("a")).toBeVisible();
  await expect.element(screen.getByText(loadedTurnsNotice)).toBeVisible();
  context.load(45);
  await screen.rerender(context.panel());
  await expect.element(repositoryPicker("a")).toBeVisible();
  await expect.element(screen.getByText(loadedTurnsNotice)).not.toBeInTheDocument();
});

it("keeps the repository the user selects over the ones turns changed", async () => {
  using context = setupPlainFolder({ edits: { 5: "b/file.ts" } });
  await using screen = await render(context.panel());
  await userEvent.click(repositoryPicker("Select a repository"));
  await userEvent.click(page.getByRole("menuitemradio", { name: "a", exact: true }));
  await expect.element(repositoryPicker("a")).toBeVisible();
  await expect.element(screen.getByText("No net changes in this selection.")).toBeVisible();
  context.load(45);
  await screen.rerender(context.panel());
  await expect.element(repositoryPicker("a")).toBeVisible();
});

it("asks for a repository when the whole conversation names none", async () => {
  using context = setupPlainFolder({ edits: {} });
  context.load(45);
  await using screen = await render(context.panel());
  await expect.element(repositoryPicker("Select a repository")).toBeVisible();
  await expect
    .element(screen.getByText(/file edits in this conversation do not show which repository/))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: "Load earlier turns" }))
    .not.toBeInTheDocument();
});

it.each([
  { label: "a folder with one repository", repositories: ["a"] },
  { label: "a worktree thread", worktreePath: "/worktree" },
])("opens the first repository of $label without asking", async ({ label: _label, ...input }) => {
  using context = setupPlainFolder({ edits: {}, ...input });
  await using screen = await render(context.panel());
  await expect.element(repositoryPicker("a")).toBeVisible();
  await expect.element(screen.getByText(loadedTurnsNotice)).not.toBeInTheDocument();
});

it("does not call a plain folder unusable before its repositories are read", async () => {
  using context = setupPlainFolder({ edits: {} });
  const listed = state.repositories!;
  const notRepository = /this workspace is not a git repository/;
  state.repositories = Atom.make(AsyncResult.initial(true));
  await using screen = await render(context.panel());
  await expect.element(screen.getByText("Loading changes...")).toBeInTheDocument();
  await expect.element(screen.getByText(notRepository)).not.toBeInTheDocument();

  state.repositories = Atom.make(AsyncResult.fail(new Error("find exited with 1")));
  await screen.rerender(context.panel());
  await expect.element(screen.getByText("find exited with 1")).toBeVisible();
  await expect.element(screen.getByText(notRepository)).not.toBeInTheDocument();

  state.repositories = Atom.make(AsyncResult.success({ folders: [] }));
  await screen.rerender(context.panel());
  await expect.element(screen.getByText(notRepository)).toBeVisible();

  state.repositories = listed;
  await screen.rerender(context.panel());
  await expect.element(repositoryPicker("Select a repository")).toBeVisible();
});

it("says a turn diff its tool call recorded only in part is incomplete", async () => {
  using context = setup("origin/orphan");
  state.turnChanges = {
    summaries: [turnSummary("run")],
    fileChanges: new Map([
      [
        "run",
        [
          {
            type: "file_change",
            fileName: "first.txt",
            diffStr:
              "diff --git a/first.txt b/first.txt\n--- a/first.txt\n+++ b/first.txt\n@@ -0,0 +1 @@\n+visible\n\n… output truncated for transport",
          },
        ],
      ],
    ]),
    items: new Map(),
  };
  useDiffPanelStore.getState().selectTurn(context.threadRef, RunId.make("run"));
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
      </div>
    </RegistryContext.Provider>,
  );
  await expect.element(screen.getByText("first.txt", { exact: true }).first()).toBeVisible();
  await expect
    .element(screen.getByText("This preview exceeds the size limit. Changes shown are incomplete."))
    .toBeVisible();
});

// Paths as git's numstat reports them; the parsed patch keeps their edge whitespace.
it.each([
  { path: " leading.ts", name: " leading.ts" },
  { path: "src/trailing.ts ", name: "src/trailing.ts " },
])("reveals the turn file $path picked from the changed files", async ({ path, name }) => {
  using context = setup("origin/orphan");
  state.diffFilesCollapsed = true;
  state.turnChanges = {
    summaries: [turnSummary("run")],
    fileChanges: new Map([
      [
        "run",
        [
          {
            type: "file_change",
            fileName: path,
            diffStr: `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\t\n@@ -0,0 +1 @@\n+revealed\n`,
          },
        ],
      ],
    ]),
    items: new Map(),
  };
  useDiffPanelStore.getState().selectTurn(context.threadRef, RunId.make("run"), path);
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
      </div>
    </RegistryContext.Provider>,
  );
  await expect
    .element(screen.getByRole("button", { name: `Collapse ${name}`, exact: true }))
    .toHaveAttribute("aria-expanded", "true");
});

it("shows a turn's edits of one file as one file and a written file as added lines", async () => {
  using context = setup("origin/orphan");
  const edit = (oldStr: string, newStr: string) => ({
    type: "file_change",
    status: "completed",
    fileName: "notes.md",
    oldStr,
    newStr,
  });
  state.turnChanges = {
    summaries: [turnSummary("run")],
    fileChanges: new Map([
      [
        "run",
        [
          edit("one\n", "uno\n"),
          edit("two\n", "dos\n"),
          {
            type: "file_change",
            status: "completed",
            fileName: "new.txt",
            newStr: "fresh\n",
            changes: [{ operation: "add", path: "new.txt" }],
          },
        ],
      ],
    ]),
    items: new Map(),
  };
  useDiffPanelStore.getState().selectTurn(context.threadRef, RunId.make("run"));
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div style={{ height: 600, display: "flex", flexDirection: "column" }}>
        <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
      </div>
    </RegistryContext.Provider>,
  );
  await expect
    .element(screen.getByRole("button", { name: /^(Collapse|Expand) notes\.md$/ }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("button", { name: /^(Collapse|Expand) new\.txt$/ }))
    .toBeVisible();
  await expect
    .element(screen.getByRole("group", { name: "3 additions, 2 deletions" }))
    .toBeVisible();
  expect(
    screen.getByRole("button", { name: /^(Collapse|Expand) notes\.md$/ }).elements(),
  ).toHaveLength(1);
});

it("opens a tool call diff expanded and uses the path its agent recorded", async () => {
  using context = setup("origin/orphan");
  state.diffFilesCollapsed = true;
  // A local thread in a project that is the repository's apps/web folder.
  state.thread = { ...state.thread!, worktreePath: null };
  state.project = { workspaceRoot: "/repo/apps/web", repositoryIdentity: { rootPath: "/repo" } };
  const status = AsyncResult.getOrThrow(context.registry.get(state.status));
  state.status = Atom.make(
    AsyncResult.success({ ...status, workingTree: { ...status.workingTree, rootPath: "/repo" } }),
  );
  // Claude's Edit can record a path relative to the workspace, unlike the repository's diffs.
  state.turnChanges.items = new Map([
    [
      paddockFileChangeKey(context.threadRef.threadId, "edit"),
      {
        type: "file_change",
        fileName: "src/a.ts",
        diffStr: "--- src/a.ts\n+++ src/a.ts\n@@ -1 +1 @@\n-before\n+after\n",
      },
    ],
  ]);
  useDiffPanelStore.getState().selectToolCall(context.threadRef, {
    threadId: context.threadRef.threadId,
    itemId: TurnItemId.make("edit"),
    revision: "1",
  });
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <div className="flex h-[600px] flex-col">
        <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
      </div>
    </RegistryContext.Provider>,
  );
  await expect
    .element(screen.getByRole("button", { name: "Collapse src/a.ts", exact: true }))
    .toHaveAttribute("aria-expanded", "true");
  await userEvent.click(screen.getByText("src/a.ts", { exact: true }));
  await vi.waitFor(() =>
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, context.threadRef),
    ).toMatchObject({ activeSurfaceId: "file:src/a.ts" }),
  );
});

it("filters base-ref dropdown rows against the search query", async () => {
  using context = setup("origin/orphan");
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByRole("combobox", { name: /Change comparison target/ }));
  const searchInput = page.getByPlaceholder("Search refs...");
  const automaticOption = page.getByRole("option", { name: "Automatic", exact: true });
  const mainOption = page.getByRole("option", { name: "main", exact: true });
  const remoteOption = page.getByRole("option", { name: /origin\/orphan/ });

  await expect.element(automaticOption).toBeVisible();
  await expect.element(mainOption).toBeVisible();
  await expect.element(remoteOption).toBeVisible();

  await userEvent.fill(searchInput, "zzz-no-match");
  await expect.element(page.getByText("No matching refs.", { exact: true })).toBeVisible();
  await expect.element(automaticOption).not.toBeInTheDocument();
  await expect.element(mainOption).not.toBeInTheDocument();
  await expect.element(remoteOption).not.toBeInTheDocument();

  await userEvent.fill(searchInput, "main");
  await expect.element(mainOption).toBeVisible();
  await expect.element(automaticOption).not.toBeInTheDocument();
  await expect.element(remoteOption).not.toBeInTheDocument();

  await userEvent.clear(searchInput);
  await expect.element(automaticOption).toBeVisible();
  await expect.element(mainOption).toBeVisible();
  await expect.element(remoteOption).toBeVisible();
});

it("selects the first matching base ref on Enter after searching", async () => {
  using context = setup("origin/orphan");
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
    </RegistryContext.Provider>,
  );
  await userEvent.click(screen.getByRole("combobox", { name: /Change comparison target/ }));
  const searchInput = page.getByPlaceholder("Search refs...");
  await userEvent.type(searchInput, "orphan");
  await expect.element(page.getByRole("option", { name: /origin\/orphan/ })).toBeVisible();
  await userEvent.keyboard("{Enter}");
  await expect.element(searchInput).not.toBeInTheDocument();
  const key = scopedThreadKey(context.threadRef);
  await vi.waitFor(() => {
    expect(useDiffPanelStore.getState().byThreadKey[key]).toEqual({
      kind: "branch",
      baseRef: "origin/orphan",
    });
    expect(useDiffPanelStore.getState().branchBaseRefByThreadKey[key]).toBe("origin/orphan");
  });
});

it("hides the Turn submenu in the diff scope menu until a turn completes", async () => {
  using context = setup("origin/orphan");
  useDiffPanelStore.getState().selectBranchBaseRef(context.threadRef, "main");
  await using screen = await render(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
    </RegistryContext.Provider>,
  );

  const scopeButton = screen.getByRole("button", { name: "Diff scope: Changes" });
  await userEvent.click(scopeButton);
  await expect
    .element(page.getByRole("menuitemradio", { name: "Changes", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("menuitemradio", { name: "Latest turn", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByRole("menuitem", { name: "Turn", exact: true }))
    .not.toBeInTheDocument();

  await userEvent.keyboard("{Escape}");
  state.turnChanges = {
    summaries: [turnSummary("run-1")],
    fileChanges: new Map(),
    items: new Map(),
  };
  await screen.rerender(
    <RegistryContext.Provider value={context.registry}>
      <DiffPanel composerDraftTarget={context.threadRef} workspaceMutationId={null} visible />
    </RegistryContext.Provider>,
  );

  await userEvent.click(scopeButton);
  await expect.element(page.getByRole("menuitem", { name: "Turn", exact: true })).toBeVisible();
});
