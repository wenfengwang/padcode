import {
  CheckpointId,
  CheckpointRef,
  CheckpointScopeId,
  NodeId,
  RunId,
  ThreadId,
  type OrchestrationV2Checkpoint,
  type OrchestrationV2CheckpointScope,
  type OrchestrationV2ProjectedTurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import { deriveThreadCheckpointSummaries } from "./threadCheckpoints.ts";
import {
  addableTaskFolderRepositories,
  deriveTurnRepositoryChanges,
  pinnableThreadRepositories,
  pinThreadRepository,
  repositoryCheckpointScopeIds,
  repositoryFilePath,
  repositorySectionForPath,
  resolveWorktreeRepositorySelection,
  rewindFileRestore,
  THREAD_REPOSITORY_SECTIONS_VISIBLE,
  isRelativePathInsideFolder,
  threadChangedRepositories,
  threadGitRepositories,
  threadOffersDiff,
  threadRepositoryChoices,
  threadRepositoryList,
  threadRepositoryScopes,
  threadRepositorySections,
  unpinThreadRepository,
  turnChanges,
  turnDiffSections,
  turnHasChanges,
  worktreeRepositoryChoices,
  agentChangedRepositories,
  agentEditedFiles,
} from "./threadRepositories.ts";

const now = DateTime.makeUnsafe("2026-11-10T00:00:00.000Z");
const rootScopeId = CheckpointScopeId.make("scope-root");

function scope(
  id: string,
  cwd: string,
  repository?: { readonly label?: string; readonly path?: string },
): OrchestrationV2CheckpointScope {
  return {
    id: CheckpointScopeId.make(id),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: NodeId.make("node"),
    parentScopeId: repository === undefined ? null : rootScopeId,
    providerThreadId: null,
    kind: repository === undefined ? "root_run" : "manual",
    ordinalWithinParent: 0,
    advancesAppRunCount: repository === undefined,
    cwd,
    ...(repository?.label === undefined ? {} : { label: repository.label }),
    ...(repository === undefined ? {} : { repositoryPath: repository.path ?? cwd }),
    createdAt: now,
  };
}

function checkpoint(
  id: string,
  scopeId: string,
  ordinal: number,
  overrides: Partial<OrchestrationV2Checkpoint> = {},
): OrchestrationV2Checkpoint {
  return {
    id: CheckpointId.make(id),
    threadId: ThreadId.make("thread"),
    scopeId: CheckpointScopeId.make(scopeId),
    runId: RunId.make(`run-${ordinal}`),
    nodeId: NodeId.make("node"),
    parentCheckpointId: null,
    ordinalWithinScope: ordinal,
    appRunOrdinal: null,
    ref: CheckpointRef.make(`refs/t3/${id}`),
    status: "ready",
    files: [],
    capturedAt: now,
    ...overrides,
  };
}

const file = (path: string, additions = 1, deletions = 0) => ({
  path,
  kind: "modified",
  additions,
  deletions,
});

const scopes = [
  scope("scope-root", "/work/wrapper"),
  scope("scope-web", "/work/wrapper/web", { label: "web" }),
  scope("scope-api", "/work/wrapper/services/api", { label: "api" }),
  scope("scope-shared", "/work/shared", { label: "api" }),
];

// A plain wrapper folder: the thread's own checkpoint is missing on every turn.
const checkpoints = [
  checkpoint("root-1", "scope-root", 1, { status: "missing", appRunOrdinal: 1 }),
  checkpoint("api-0", "scope-api", 0, { runId: null }),
  checkpoint("api-1", "scope-api", 1, { files: [file("src/index.ts", 4, 2)] }),
  checkpoint("web-0", "scope-web", 0, { runId: null, status: "missing" }),
  checkpoint("web-1", "scope-web", 1),
  checkpoint("root-2", "scope-root", 2, { status: "missing", appRunOrdinal: 2 }),
  checkpoint("shared-1", "scope-shared", 1, { runId: null }),
  checkpoint("shared-2", "scope-shared", 2, {
    files: [file("a.ts")],
    filesTotal: { count: 300, additions: 900, deletions: 30 },
  }),
];

describe("threadRepositoryScopes", () => {
  it("lists repository scopes by name, then path, relative to the thread's folder", () => {
    expect(
      threadRepositoryScopes({ checkpointScopes: scopes }).map((entry) => [
        entry.name,
        entry.relativePath,
        entry.cwd,
      ]),
    ).toEqual([
      ["api", "../shared", "/work/shared"],
      ["api", "services/api", "/work/wrapper/services/api"],
      ["web", "web", "/work/wrapper/web"],
    ]);
    expect([...repositoryCheckpointScopeIds(scopes)]).toEqual([
      "scope-web",
      "scope-api",
      "scope-shared",
    ]);
  });

  it("names an unlabelled repository after its folder on Windows and POSIX", () => {
    const [repository] = threadRepositoryScopes({
      checkpointScopes: [
        scope("scope-root", "C:\\Work\\Wrapper"),
        scope("scope-api", "c:\\work\\wrapper\\api", {}),
      ],
    });
    expect(repository).toMatchObject({ name: "api", relativePath: "api" });
    expect(
      threadRepositoryScopes({
        checkpointScopes: [scope("scope-root", "C:\\work"), scope("scope-api", "D:\\api", {})],
      })[0],
    ).not.toHaveProperty("relativePath");
    expect(
      threadRepositoryScopes({
        checkpointScopes: [
          scope("scope-root", "/work/task"),
          scope("scope-api", String.raw`/work/task\outside`, {}),
        ],
      })[0],
    ).toMatchObject({ name: String.raw`task\outside` });
  });
});

describe("threadRepositorySections", () => {
  const changed = threadChangedRepositories({ checkpoints, checkpointScopes: scopes });

  it("does not mistake a POSIX backslash for a task-folder separator", () => {
    const sibling = String.raw`/work/task\outside`;
    const child = "/work/task/outside";
    const literalChild = String.raw`/work/task/\\repo`;
    const sections = threadRepositorySections({
      changed: [
        {
          name: "api",
          cwd: sibling,
          repositoryPath: sibling,
        },
        {
          name: "api",
          cwd: child,
          repositoryPath: child,
        },
        {
          name: "repo",
          cwd: literalChild,
          repositoryPath: literalChild,
        },
      ],
      pinned: [],
      threadCwd: "/work/task",
      showAll: false,
      taskFolder: { root: "/work/task", repositories: [] },
    });
    expect(sections.visible).toEqual([
      { key: child, name: "api", cwd: child, origin: "changed" },
      { key: literalChild, name: "repo", cwd: literalChild, origin: "changed" },
    ]);
  });

  it("orders changed repositories by their latest turn, newest first", () => {
    expect(changed.map((entry) => entry.cwd)).toEqual([
      "/work/shared",
      "/work/wrapper/services/api",
      "/work/wrapper/web",
    ]);
    // A loaded snapshot lists checkpoints by scope, not in the order they were captured.
    expect(
      threadChangedRepositories({
        checkpoints: [
          checkpoint("api-3", "scope-api", 3),
          checkpoint("shared-1", "scope-shared", 1),
          checkpoint("web-2", "scope-web", 2),
          checkpoint("web-1", "scope-web", 1),
        ],
        checkpointScopes: scopes,
      }).map((entry) => entry.cwd),
    ).toEqual(["/work/wrapper/services/api", "/work/wrapper/web", "/work/shared"]);
    // A baseline alone is no change: without a turn the repository sorts last, by name.
    expect(
      threadChangedRepositories({
        checkpoints: [
          checkpoint("web-0", "scope-web", 0, { runId: null }),
          checkpoint("api-1", "scope-api", 1),
        ],
        checkpointScopes: scopes,
      }).map((entry) => entry.cwd),
    ).toEqual(["/work/wrapper/services/api", "/work/shared", "/work/wrapper/web"]);
  });

  it("puts pins first, drops the thread's own folder, and folds the rest away", () => {
    const pinned = [
      { repositoryPath: "/work/wrapper/docs", name: "docs" },
      { repositoryPath: "/work/wrapper/web", name: "web" },
      { repositoryPath: "/work/wrapper", name: "wrapper" },
    ];
    const sections = threadRepositorySections({
      changed,
      pinned,
      threadCwd: "/work/wrapper",
      showAll: false,
    });
    expect(sections.visible.map((section) => [section.key, section.origin])).toEqual([
      ["/work/wrapper/docs", "pinned"],
      ["/work/wrapper/web", "pinned"],
      ["/work/shared", "changed"],
      ["/work/wrapper/services/api", "changed"],
    ]);
    expect(sections.hidden).toEqual([]);
    // A thread that reaches no tracked repository lists what it changed, and no pin.
    expect(
      threadRepositorySections({
        changed,
        pinned,
        threadCwd: "/work/wrapper",
        showAll: false,
        reachesTracked: false,
      }).visible.map((section) => section.origin),
    ).toEqual(["changed", "changed", "changed"]);

    const many = Array.from({ length: THREAD_REPOSITORY_SECTIONS_VISIBLE + 2 }, (_, index) => ({
      repositoryPath: `/work/extra-${index}`,
      name: `extra-${index}`,
    }));
    const folded = threadRepositorySections({
      changed: [],
      pinned: many,
      threadCwd: null,
      showAll: false,
    });
    expect(folded.visible).toHaveLength(THREAD_REPOSITORY_SECTIONS_VISIBLE);
    expect(folded.hidden.map((section) => section.name)).toEqual(["extra-4", "extra-5"]);
    expect(
      threadRepositorySections({ changed: [], pinned: many, threadCwd: null, showAll: true })
        .visible,
    ).toHaveLength(many.length);
  });

  it("pins once, unpins, and offers only Git folders that are not shown", () => {
    const docs = { repositoryPath: "/work/wrapper/docs", name: "docs" };
    const pinned = pinThreadRepository([], docs);
    expect(pinThreadRepository(pinned, { ...docs, name: "renamed" })).toBe(pinned);
    expect(unpinThreadRepository(pinned, "/work/elsewhere")).toBe(pinned);
    expect(unpinThreadRepository(pinned, docs.repositoryPath)).toEqual([]);

    const sections = threadRepositorySections({
      changed,
      pinned,
      threadCwd: "/work/wrapper",
      showAll: false,
    });
    expect(
      pinnableThreadRepositories({
        sections,
        threadCwd: "/work/wrapper",
        folders: [
          { path: "/work/wrapper", name: "wrapper", state: "git" },
          { path: "/work/wrapper/docs", name: "docs", state: "git" },
          { path: "/work/wrapper/web", name: "web", state: "git" },
          { path: "/work/wrapper/notes", name: "notes", state: "plain" },
          { path: "/work/wrapper/gone", name: "gone", state: "missing" },
          { path: "/work/wrapper/cli", name: "cli", state: "git" },
        ],
      }),
    ).toEqual([{ repositoryPath: "/work/wrapper/cli", name: "cli" }]);
  });

  it("offers Git changes of every repository a thread reaches, changed ones first", () => {
    const changed = [{ repositoryPath: "/work/web", name: "web", cwd: "/work/web" }];
    const folders = [
      { path: "/work", name: "work", state: "git" as const },
      { path: "/work/api", name: "api", state: "git" as const },
      { path: "/work/web", name: "web", state: "git" as const },
      { path: "/work/notes", name: "notes", state: "plain" as const },
    ];
    expect(
      threadGitRepositories({ changed, taskFolder: null, folders, threadCwd: "/work" }),
    ).toEqual([...changed, { repositoryPath: "/work/api", name: "api", cwd: "/work/api" }]);
    // A worktree thread reads its own checkouts, never the shared ones.
    expect(
      threadGitRepositories({
        changed: [{ repositoryPath: "/work/api", name: "api", cwd: "/work/api" }],
        taskFolder: {
          repositories: [{ repositoryPath: "/work/api", worktreePath: "/wt/api", name: "api" }],
        },
        folders,
        threadCwd: "/wt",
      }),
    ).toEqual([{ repositoryPath: "/work/api", name: "api", cwd: "/wt/api" }]);
  });

  it("lists a task folder's worktrees, changed first, and never a shared checkout", () => {
    const taskFolder = {
      root: "/wt/task",
      projectRoot: "/work/wrapper",
      repositories: [
        { repositoryPath: "/work/wrapper/docs", worktreePath: "/wt/task/docs", name: "docs" },
        { repositoryPath: "/work/wrapper/web", worktreePath: "/wt/task/web", name: "web" },
        {
          repositoryPath: "/work/wrapper/services/api",
          worktreePath: "/wt/task/services/api",
          name: "api",
        },
      ],
    };
    const submodule = {
      scopeId: CheckpointScopeId.make("scope:lib"),
      name: "lib",
      repositoryPath: "/work/wrapper/web/vendor/lib",
      cwd: "/wt/task/web/vendor/lib",
    };
    const sections = threadRepositorySections({
      // `/work/shared` is changed but has no worktree in the task folder.
      changed: [...changed, submodule],
      pinned: [{ repositoryPath: "/work/wrapper/cli", name: "cli" }],
      threadCwd: "/wt/task",
      showAll: false,
      taskFolder,
    });
    expect(sections.visible.map((section) => [section.key, section.cwd, section.origin])).toEqual([
      ["/work/wrapper/services/api", "/wt/task/services/api", "worktree"],
      ["/work/wrapper/web", "/wt/task/web", "worktree"],
      ["/work/wrapper/docs", "/wt/task/docs", "worktree"],
      // A submodule the thread changed inside one of its worktrees.
      ["/work/wrapper/web/vendor/lib", "/wt/task/web/vendor/lib", "changed"],
    ]);
    expect(
      threadRepositorySections({
        changed,
        pinned: [],
        threadCwd: "/wt/task",
        showAll: false,
        taskFolder: { root: "/wt/task", repositories: [] },
      }).visible,
    ).toEqual([]);

    expect(
      addableTaskFolderRepositories({
        taskFolder,
        folders: [
          { path: "/work/wrapper", name: "wrapper", state: "git" },
          { path: "/work/wrapper/docs", name: "docs", state: "git" },
          { path: "/work/wrapper/notes", name: "notes", state: "plain" },
          { path: "/work/shared", name: "shared", state: "git" },
        ],
      }),
    ).toEqual([{ repositoryPath: "/work/shared", name: "shared" }]);
  });
});

describe("threadRepositoryList", () => {
  const projection = { checkpoints, checkpointScopes: scopes };
  const thread = {
    isAgentThread: false,
    tracksFolders: true,
    worktreePath: null,
    taskFolder: null,
    threadCwd: "/work/wrapper",
    folderIsRepo: false,
    changed: [],
    pinned: [],
    showAll: false,
    canReadFiles: true,
    canAddWorktree: false,
  };
  const docs = { repositoryPath: "/work/wrapper/docs", name: "docs" };

  it("lists what an agent thread pins, offers its folder's repositories, and explains no empty list", () => {
    const agent = { ...thread, isAgentThread: true, tracksFolders: false };
    expect(threadRepositoryList(agent)).toEqual({
      visible: [],
      hidden: [],
      foldable: false,
      offersPicker: true,
      emptyNote: null,
    });
    expect(
      threadRepositoryList({ ...agent, pinned: [docs] }).visible.map((section) => section.key),
    ).toEqual([docs.repositoryPath]);
    expect(threadRepositoryList({ ...agent, canReadFiles: false }).offersPicker).toBe(false);
  });

  it("explains an empty list only for a folder that is no repository and reaches tracked ones", () => {
    expect(threadRepositoryList(thread)).toMatchObject({
      offersPicker: true,
      emptyNote: "changes",
    });
    expect(threadRepositoryList({ ...thread, folderIsRepo: true }).emptyNote).toBe(null);
    expect(
      threadRepositoryList({
        ...thread,
        changed: threadChangedRepositories(projection),
      }).visible.map((section) => section.origin),
    ).toEqual(["changed", "changed", "changed"]);
    // A project that tracks nothing lists what the thread changed, and no pin or picker.
    expect(
      threadRepositoryList({
        ...thread,
        tracksFolders: false,
        pinned: [docs],
        changed: threadChangedRepositories(projection),
      }),
    ).toMatchObject({ offersPicker: false, emptyNote: null });
    expect(
      threadRepositoryList({ ...thread, tracksFolders: false, pinned: [docs] }).visible,
    ).toEqual([]);
  });

  it("reaches a worktree thread's task folder only, and adds worktrees only when allowed", () => {
    const worktree = { ...thread, worktreePath: "/wt/task", threadCwd: "/wt/task" };
    expect(threadRepositoryList(worktree)).toMatchObject({ offersPicker: false, emptyNote: null });
    const taskFolder = { root: "/wt/task", repositories: [] };
    expect(threadRepositoryList({ ...worktree, taskFolder })).toMatchObject({
      offersPicker: false,
      emptyNote: "worktrees",
    });
    expect(
      threadRepositoryList({ ...worktree, taskFolder, canAddWorktree: true }).offersPicker,
    ).toBe(true);
  });

  it("folds sections past the visible few until all are shown", () => {
    const pinned = Array.from({ length: THREAD_REPOSITORY_SECTIONS_VISIBLE + 1 }, (_, index) => ({
      repositoryPath: `/work/extra-${index}`,
      name: `extra-${index}`,
    }));
    expect(threadRepositoryList({ ...thread, pinned }).foldable).toBe(true);
    expect(threadRepositoryList({ ...thread, pinned, showAll: true }).foldable).toBe(true);
    expect(threadRepositoryList({ ...thread, pinned: pinned.slice(1) }).foldable).toBe(false);
  });
});

describe("threadRepositoryChoices", () => {
  const folders = [
    { path: "/work/wrapper", name: "wrapper", state: "git" as const },
    { path: "/work/wrapper/api", name: "api", state: "git" as const },
    { path: "/work/wrapper/web", name: "web", state: "git" as const },
  ];

  it("offers the repositories not shown besides the thread's own folder", () => {
    const sections = threadRepositorySections({
      changed: [],
      pinned: [{ repositoryPath: "/work/wrapper/web", name: "web" }],
      threadCwd: "/work/wrapper",
      showAll: false,
    });
    expect(
      threadRepositoryChoices({ folders, sections, threadCwd: "/work/wrapper", taskFolder: null }),
    ).toEqual([{ repositoryPath: "/work/wrapper/api", name: "api" }]);
  });

  it("offers a task folder the repositories it has no worktree of", () => {
    expect(
      threadRepositoryChoices({
        folders,
        sections: { visible: [], hidden: [] },
        threadCwd: "/wt/task",
        taskFolder: {
          projectRoot: "/work/wrapper",
          repositories: [
            { repositoryPath: "/work/wrapper/api", worktreePath: "/wt/task/api", name: "api" },
          ],
        },
      }),
    ).toEqual([{ repositoryPath: "/work/wrapper/web", name: "web" }]);
  });
});

describe("rewindFileRestore", () => {
  const projection = { checkpointScopes: scopes, checkpoints };
  const missingRoot = (appRunOrdinal: number | null) =>
    ({ status: "missing", appRunOrdinal }) as const;
  const linkedProjectFolder = { projectIsWorktree: false };

  it.each([
    {
      why: "a ready snapshot restores every file",
      checkpoint: { status: "ready", appRunOrdinal: 1 } as const,
      taskFolder: null,
      restores: "files",
    },
    {
      why: "a linked project folder restores a repository's own checkpoint",
      checkpoint: missingRoot(1),
      taskFolder: linkedProjectFolder,
      restores: "repositories",
    },
    {
      why: "the thread start restores a repository's baseline",
      checkpoint: missingRoot(null),
      taskFolder: linkedProjectFolder,
      restores: "repositories",
    },
    {
      why: "no repository changed after the target",
      checkpoint: missingRoot(3),
      taskFolder: linkedProjectFolder,
      restores: null,
    },
    {
      why: "a worktree project folder needs its own snapshot",
      checkpoint: missingRoot(1),
      taskFolder: { projectIsWorktree: true },
      restores: null,
    },
    {
      why: "a thread outside a task folder has only its own snapshot",
      checkpoint: missingRoot(1),
      taskFolder: null,
      restores: null,
    },
    {
      why: "a stale snapshot restores nothing",
      checkpoint: { status: "stale", appRunOrdinal: 1 } as const,
      taskFolder: linkedProjectFolder,
      restores: null,
    },
    { why: "no target", checkpoint: undefined, taskFolder: linkedProjectFolder, restores: null },
  ])("$why", ({ checkpoint: target, taskFolder, restores }) => {
    expect(rewindFileRestore({ projection, checkpoint: target, taskFolder })).toBe(restores);
  });

  it("ignores the thread's own scope when looking for repository snapshots", () => {
    expect(
      rewindFileRestore({
        projection: {
          checkpointScopes: [scope("scope-root", "/work/wrapper")],
          checkpoints: [checkpoint("root-1", "scope-root", 1, { appRunOrdinal: 1 })],
        },
        checkpoint: missingRoot(1),
        taskFolder: linkedProjectFolder,
      }),
    ).toBe(null);
  });
});

describe("isRelativePathInsideFolder", () => {
  it.each([
    ["api", undefined, true],
    ["..api", undefined, true],
    ["../api", undefined, false],
    ["..", undefined, false],
    ["D:/api", undefined, false],
    [String.raw`\\repo`, "/work/task", true],
    [String.raw`\\repo`, String.raw`C:\work\task`, false],
  ])("%j relative to %j is inside: %j", (relativePath, folder, inside) => {
    expect(isRelativePathInsideFolder(relativePath, folder)).toBe(inside);
  });
});

describe("worktree repository selection", () => {
  const folders = [
    { path: "/work/wrapper/web", name: "web", state: "git" },
    { path: "/work/wrapper/services/api", name: "api", state: "git" },
    { path: "/work/wrapper/notes", name: "notes", state: "plain" },
    { path: "/work/wrapper/scratch", name: "scratch", state: "git", hasCommits: false },
    { path: "/work/shared", name: "shared", state: "git" },
  ] as const;
  const choices = worktreeRepositoryChoices({ folders, projectRoot: "/work/wrapper" });

  it("offers tracked Git folders with their place inside the project folder", () => {
    expect(choices).toEqual([
      { repositoryPath: "/work/wrapper/web", name: "web", relativePath: "web" },
      { repositoryPath: "/work/wrapper/services/api", name: "api", relativePath: "services/api" },
      { repositoryPath: "/work/shared", name: "shared" },
    ]);
  });

  it("does not mistake a POSIX backslash for a project-folder separator", () => {
    const sibling = String.raw`/work/task\outside`;
    const child = "/work/task/outside";
    const literalChild = String.raw`/work/task/\\repo`;
    expect(
      worktreeRepositoryChoices({
        projectRoot: "/work/task",
        folders: [
          { path: sibling, name: "api", state: "git" },
          { path: child, name: "api", state: "git" },
          { path: literalChild, name: "repo", state: "git" },
        ],
      }),
    ).toEqual([
      { repositoryPath: sibling, name: "api" },
      { repositoryPath: child, name: "api", relativePath: "outside" },
      { repositoryPath: literalChild, name: "repo", relativePath: String.raw`\\repo` },
    ]);
  });

  it("takes every repository by default and sends nothing until the user chooses", () => {
    expect(resolveWorktreeRepositorySelection({ choices, chosen: undefined })).toEqual({
      selected: ["/work/wrapper/web", "/work/wrapper/services/api", "/work/shared"],
      label: "All repositories",
      needsChoice: false,
      strategyRepositories: undefined,
    });
  });

  it("sends the chosen repositories the project still tracks, and an empty choice as none", () => {
    expect(
      resolveWorktreeRepositorySelection({
        choices,
        chosen: ["/work/shared", "/work/untracked", "/work/wrapper/web"],
      }),
    ).toMatchObject({
      label: "2 repositories",
      strategyRepositories: [{ path: "/work/wrapper/web" }, { path: "/work/shared" }],
    });
    expect(resolveWorktreeRepositorySelection({ choices, chosen: [] })).toMatchObject({
      label: "No repositories",
      needsChoice: false,
      strategyRepositories: [],
    });
  });

  it("takes none by default above the server's limit and asks for a choice", () => {
    const many = Array.from({ length: 9 }, (_, index) => ({
      repositoryPath: `/work/wrapper/repo-${index}`,
      name: `repo-${index}`,
    }));
    expect(resolveWorktreeRepositorySelection({ choices: many, chosen: undefined })).toEqual({
      selected: [],
      label: "Choose repositories",
      needsChoice: true,
      strategyRepositories: undefined,
    });
    expect(
      resolveWorktreeRepositorySelection({ choices: many.slice(0, 8), chosen: undefined }).selected,
    ).toHaveLength(8);
  });

  it("sends a stored choice as it is while the tracked folders are still loading", () => {
    expect(
      resolveWorktreeRepositorySelection({ choices: null, chosen: ["/work/shared"] }),
    ).toMatchObject({ needsChoice: false, strategyRepositories: [{ path: "/work/shared" }] });
    expect(
      resolveWorktreeRepositorySelection({ choices: null, chosen: undefined }).strategyRepositories,
    ).toBeUndefined();
  });
});

describe("deriveTurnRepositoryChanges", () => {
  it("groups each run's repository checkpoints and marks a repository without a baseline", () => {
    const byRun = deriveTurnRepositoryChanges({ checkpoints, checkpointScopes: scopes });
    expect([...byRun.keys()]).toEqual(["run-1", "run-2"]);
    expect(byRun.get(RunId.make("run-1"))).toEqual([
      {
        scopeId: "scope-api",
        name: "api",
        repositoryPath: "/work/wrapper/services/api",
        cwd: "/work/wrapper/services/api",
        relativePath: "services/api",
        files: [file("src/index.ts", 4, 2)],
        baselineMissing: false,
      },
      {
        scopeId: "scope-web",
        name: "web",
        repositoryPath: "/work/wrapper/web",
        cwd: "/work/wrapper/web",
        relativePath: "web",
        files: [],
        baselineMissing: true,
      },
    ]);
  });

  it("leaves out a repository checkpoint with no files and a recorded baseline", () => {
    const byRun = deriveTurnRepositoryChanges({
      checkpoints: [
        checkpoint("api-0", "scope-api", 0, { runId: null }),
        checkpoint("api-1", "scope-api", 1),
      ],
      checkpointScopes: scopes,
    });
    expect(byRun.size).toBe(0);
  });

  it("keeps an unchanged turn's repositories when a later turn adds checkpoints", () => {
    const before = deriveTurnRepositoryChanges({
      checkpoints: checkpoints.slice(0, 5),
      checkpointScopes: scopes,
    });
    const after = deriveTurnRepositoryChanges({ checkpoints, checkpointScopes: scopes });
    expect(after.get(RunId.make("run-1"))).toBe(before.get(RunId.make("run-1")));
  });

  it("gives nothing for a thread without repository scopes", () => {
    expect(
      deriveTurnRepositoryChanges({
        checkpoints: [checkpoint("root-1", "scope-root", 1, { files: [file("a.ts")] })],
        checkpointScopes: [scopes[0]!],
      }).size,
    ).toBe(0);
  });
});

describe("turn changes", () => {
  const summaries = deriveThreadCheckpointSummaries({
    checkpoints,
    checkpointScopes: scopes,
    messages: [],
  });

  it("attaches repositories to the thread's own turn summary and no summary of their own", () => {
    expect(summaries.map((summary) => [summary.runId, summary.status])).toEqual([
      ["run-1", "missing"],
      ["run-2", "missing"],
    ]);
    expect(summaries[0]!.repositories?.map((repository) => repository.name)).toEqual([
      "api",
      "web",
    ]);
  });

  it("shows a turn whose own checkpoint is missing when repositories changed", () => {
    expect(summaries.map(turnHasChanges)).toEqual([true, true]);
    expect(turnHasChanges({ files: [] })).toBe(false);
    expect(turnHasChanges({ files: [file("a.ts")] })).toBe(true);
  });

  it("totals the thread folder and every repository, honoring truncated file lists", () => {
    expect(turnChanges(summaries[0]!).totals).toEqual({ count: 1, additions: 4, deletions: 2 });
    expect(
      turnChanges({ files: [file("root.ts", 2, 1)], repositories: summaries[1]!.repositories })
        .totals,
    ).toEqual({ count: 301, additions: 902, deletions: 31 });
    expect(turnChanges({ files: [file("root.ts")] })).toEqual({
      rootFiles: [file("root.ts")],
      repositories: [],
      totals: { count: 1, additions: 1, deletions: 0 },
    });
  });
});

describe("turnDiffSections", () => {
  const sections = turnDiffSections(
    {
      diff: "diff --git a/README.md b/README.md\n",
      repositories: [
        { name: "api", repositoryPath: "/work/api", relativePath: "api", diff: "diff api\n" },
        { name: "empty", repositoryPath: "/work/empty", relativePath: "empty", diff: "" },
        {
          name: "api-client",
          repositoryPath: "/work/api/client",
          relativePath: "api/client",
          diff: "diff client\n",
        },
        { name: "shared", repositoryPath: "/shared", relativePath: "../shared", diff: "diff s\n" },
      ],
    },
    "wrapper",
  );

  it("puts the thread folder first and drops empty patches", () => {
    expect(sections.map(({ key, name, relativePath }) => [key, name, relativePath])).toEqual([
      [".", "wrapper", ""],
      ["/work/api", "api", "api"],
      ["/work/api/client", "api-client", "api/client"],
      ["/shared", "shared", "../shared"],
    ]);
    expect(turnDiffSections({ diff: "" }, "wrapper")).toEqual([]);
    expect(turnDiffSections({ diff: "", repositories: [] }, "wrapper")).toEqual([]);
  });

  it("maps a thread-relative path back to the innermost repository", () => {
    expect(repositoryFilePath("api/client", "src/a.ts")).toBe("api/client/src/a.ts");
    expect(repositoryFilePath("", "src/a.ts")).toBe("src/a.ts");
    const match = repositorySectionForPath(sections, "api/client/src/a.ts");
    expect([match?.section.name, match?.path]).toEqual(["api-client", "src/a.ts"]);
    expect(repositorySectionForPath(sections, "../shared/x.ts")?.path).toBe("x.ts");
    expect(repositorySectionForPath(sections, "README.md")).toBeNull();
    expect(repositorySectionForPath(sections, "apiary/x.ts")).toBeNull();
  });
});

describe("agent changed repositories", () => {
  const fileChange = (
    id: string,
    status: string,
    paths: ReadonlyArray<string>,
  ): OrchestrationV2ProjectedTurnItem =>
    ({
      item: {
        id,
        type: "file_change",
        status,
        changes: paths.map((path) => ({ operation: "update", path })),
      },
    }) as unknown as OrchestrationV2ProjectedTurnItem;
  const folders = [
    { path: "/w/app", name: "app", state: "git" as const },
    { path: "/w/app/vendor/lib", name: "lib", state: "git" as const },
    { path: "/w/notes", name: "notes", state: "plain" as const },
    { path: "/w/api", name: "api", state: "git" as const },
  ];

  it("lists the files edited by applied changes, the latest first, a relative one in the thread folder", () => {
    const items = [
      fileChange("a", "completed", ["/w/app/one.ts"]),
      fileChange("b", "failed", ["/w/api/skipped.ts"]),
      fileChange("c", "completed", ["src/two.ts", "/w/app/one.ts"]),
    ];
    expect(agentEditedFiles(items, "/w/api/")).toEqual(["/w/api/src/two.ts", "/w/app/one.ts"]);
  });

  it("puts each file in the innermost Git folder around it, the latest edited repository first", () => {
    expect(
      agentChangedRepositories({
        files: [
          "/w/app/vendor/lib/x.ts",
          "/w/notes/a.md",
          "/w/api/b.ts",
          "/w/app/c.ts",
          "/w/apps/d",
        ],
        folders,
      }),
    ).toEqual([
      { repositoryPath: "/w/app/vendor/lib", name: "lib", cwd: "/w/app/vendor/lib" },
      { repositoryPath: "/w/api", name: "api", cwd: "/w/api" },
      { repositoryPath: "/w/app", name: "app", cwd: "/w/app" },
    ]);
  });
});

describe("threadOffersDiff", () => {
  const plainFolder = {
    folderIsRepo: false,
    listsRepositories: true,
    repositoryCount: 0,
    turnsNameRepositories: false,
  };
  it.each([
    { label: "a Git folder", folderIsRepo: true, offers: true },
    { label: "a folder not read yet", folderIsRepo: undefined, offers: true },
    { label: "repositories not listed yet", repositoryCount: null, offers: true },
    { label: "several repositories", repositoryCount: 2, offers: true },
    { label: "one repository", repositoryCount: 1, offers: true },
    { label: "turns that name repositories", turnsNameRepositories: true, offers: true },
    { label: "no repository", offers: false },
    {
      label: "a draft in a plain folder",
      listsRepositories: false,
      repositoryCount: null,
      offers: false,
    },
  ])("$label: $offers", ({ label: _label, offers, ...input }) => {
    expect(threadOffersDiff({ ...plainFolder, ...input })).toBe(offers);
  });
});
