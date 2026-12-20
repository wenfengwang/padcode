import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { act, render, stubGlobal } from "../../test/render";
import { CommandPalette } from "./CommandPalette";
import { openCommandPalette } from "../commandPaletteBus";
import { DraftId, useComposerDraftStore } from "../composerDraftStore";
import { moveDraftToProject } from "../lib/moveDraftToProject";
import { primaryServerKeybindingsAtom } from "../state/server";
import { agentDirectoryAtom, agentSandboxStatusesAtom } from "../state/agents";
import { filesystemEnvironment } from "../state/filesystem";
import {
  agentAddedProjectKeysAtom,
  agentProjectCommands,
  projectEnvironment,
} from "../state/projects";
import { sandboxActivity } from "../state/sandboxActivity";
import { agentWorkspaceCommands } from "../state/workspaceCommands";
import { openThreadWorkspaceDialog } from "../state/threadWorkspace";
import { AsyncResult } from "effect/reactivity";

type AddFolder = { readonly environmentId: EnvironmentId; readonly folder: string };
type Clone = AddFolder & { readonly remoteUrl: string };

const scopes = vi.hoisted(() => ({
  isBrowsePending: false,
  projects: [] as EnvironmentProject[],
  saved: new Set<string>(),
  hasRemote: false,
  sandboxStatuses: new Map<string, unknown>(),
  browse: vi.fn().mockResolvedValue({ _tag: "Success", value: { entries: [] } }),
  moveWorkspace: vi.fn().mockResolvedValue({ _tag: "Success" }),
  openDraft: vi.fn<(projectRef?: ReturnType<typeof scopeProjectRef>) => Promise<void>>(),
  addProject: vi.fn<(command?: AddFolder) => Promise<{ _tag: "Success"; value: ProjectId }>>(),
  clone: vi.fn<(command: Clone) => Promise<{ _tag: "Success"; value: ProjectId }>>(),
  waitForProject:
    vi.fn<
      (projectRef: ReturnType<typeof scopeProjectRef>) => Promise<EnvironmentProject | undefined>
    >(),
}));
const setup = (isBrowsePending = false) => {
  scopes.hasRemote = false;
  scopes.projects = [];
  scopes.saved = new Set();
  scopes.sandboxStatuses = new Map();
  scopes.browse.mockClear();
  scopes.moveWorkspace.mockClear();
  scopes.openDraft.mockReset().mockResolvedValue(undefined);
  scopes.addProject.mockReset().mockImplementation(async (command) => ({
    _tag: "Success",
    value: ProjectId.make(command?.folder ?? ""),
  }));
  scopes.clone.mockReset().mockImplementation(async (command) => ({
    _tag: "Success",
    value: ProjectId.make(command.folder),
  }));
  scopes.isBrowsePending = isBrowsePending;
  scopes.waitForProject
    .mockReset()
    .mockImplementation(async (projectRef) => project(projectRef.projectId));
  return vi.spyOn(sandboxActivity, "userAction").mockImplementation(() => undefined);
};
const agent = (id: string, name: string) => ({
  environmentId: EnvironmentId.make(id),
  agent: { id, metadata: { name }, createdAt: "2026-03-01T00:00:00.000Z" },
  displayName: name,
});

vi.mock("@effect/atom-react", async (original) => ({
  ...(await original<typeof import("@effect/atom-react")>()),
  useAtomValue: (atom: unknown) =>
    atom === primaryServerKeybindingsAtom
      ? DEFAULT_RESOLVED_KEYBINDINGS
      : atom === agentDirectoryAtom
        ? AsyncResult.success([
            agent("local", "Sandbox"),
            ...(scopes.hasRemote ? [agent("remote", "Build machine")] : []),
          ])
        : atom === agentSandboxStatusesAtom
          ? scopes.sandboxStatuses
          : atom === agentAddedProjectKeysAtom
            ? scopes.saved
            : [],
}));
vi.mock("../hooks/useTheme", () => ({
  useRenderedAppearance: () => "light",
  useTheme: () => ({ theme: "t3-chat", resolvedTheme: "light", appearanceMode: "light" }),
}));
vi.mock("../hooks/useCustomThemes", () => ({ useCustomThemes: () => [] }));
vi.mock("../hooks/useEnvironmentTheme", () => ({ useEnvironmentThemeDefinitions: () => [] }));
vi.mock("../hooks/useSettings", async (original) => ({
  ...(await original<typeof import("../hooks/useSettings")>()),
  useClientSettings: () => DEFAULT_CLIENT_SETTINGS,
  useUpdateEnvironmentSettings: () => () => undefined,
}));
vi.mock("../hooks/useScratchProject", () => ({
  useScratchProject: () => ({ scratchEnvironmentId: () => null }),
}));
vi.mock("../hooks/useHandleNewThread", () => ({
  useHandleNewThread: () => ({
    activeDraftThread: null,
    activeThread: null,
    defaultProjectRef: null,
    handleNewThread: scopes.openDraft,
  }),
  useNewThreadHandler: () => async () => undefined,
}));
vi.mock("../hooks/useOpenPanelPullRequestUrl", () => ({ useOpenPanelPullRequestUrl: () => null }));
vi.mock("../connection/useDesktopLocalBootstraps", () => ({ useDesktopLocalBootstraps: () => [] }));
vi.mock("../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === agentProjectCommands.addFolder
      ? scopes.addProject
      : command === agentWorkspaceCommands.clone
        ? scopes.clone
        : command === projectEnvironment.moveThreadWorkspace
          ? scopes.moveWorkspace
          : async () => ({ _tag: "Success", value: undefined }),
}));
vi.mock("../state/agentFiles", async (original) => ({
  ...(await original<typeof import("../state/agentFiles")>()),
  useAgentFilesAccess: () => ({
    canWriteFiles: true,
    canReadFiles: true,
    isPending: false,
    error: null,
  }),
  readAgentFilesAccess: () => true,
}));
vi.mock("../state/use-atom-query-runner", () => ({
  useAtomQueryRunner: () => scopes.browse,
}));
vi.mock("../state/environments", async (original) => ({
  ...(await original<typeof import("../state/environments")>()),
  useEnvironments: () => ({
    environments: [
      {
        environmentId: "local",
        label: "Local",
        connection: { phase: "connected" },
        entry: { target: { _tag: "PrimaryConnectionTarget" } },
        serverConfig: {
          environment: { platform: { os: "linux" }, capabilities: {} },
          settings: { addProjectBaseDirectory: "/workspace/" },
        },
      },
      ...(scopes.hasRemote
        ? [
            {
              environmentId: "remote",
              label: "Build machine",
              connection: { phase: "connected" },
              entry: { target: { _tag: "BearerConnectionTarget", connectionId: "saved:remote" } },
              serverConfig: {
                environment: { platform: { os: "linux" }, capabilities: {} },
                settings: { addProjectBaseDirectory: "/remote/" },
              },
            },
          ]
        : []),
    ],
  }),
  usePrimaryEnvironmentId: () => "local",
  useEnvironmentProviders: () => new Map(),
}));
vi.mock("../state/entities", async (original) => ({
  ...(await original<typeof import("../state/entities")>()),
  useProjects: () => scopes.projects,
  useThreadShells: () => [],
  useVisibleThreadShells: () => [],
  useHiddenThreadKeys: () => new Set(),
  useAnyEnvironmentHiding: () => false,
  useEnvironmentThreadRefs: () => [],
  useServerConfigs: () => new Map(),
  waitForProject: scopes.waitForProject,
}));
vi.mock("../state/queries", async (original) => ({
  ...(await original<typeof import("../state/queries")>()),
  useThreadSearch: (_environmentIds: unknown, query: string) => ({
    matches: [],
    query,
    isPending: false,
  }),
}));
vi.mock("../state/query", async (original) => ({
  ...(await original<typeof import("../state/query")>()),
  useEnvironmentQuery: (atom: unknown) => {
    const remoteBrowse = (partialPath: string) =>
      filesystemEnvironment.browse({
        environmentId: EnvironmentId.make("remote"),
        input: { partialPath },
      });
    const data =
      scopes.hasRemote && atom === remoteBrowse("/remote/")
        ? { parentPath: "/remote", entries: [{ name: "app", fullPath: "/remote/app" }] }
        : scopes.hasRemote && atom === remoteBrowse("/remote/app/")
          ? { parentPath: "/remote/app", entries: [] }
          : undefined;
    return { data, isLoading: false, isPending: scopes.isBrowsePending };
  },
}));
vi.mock("./settings/useAvailableSettingsSearchItems", () => ({
  useAvailableSettingsSearchItems: () => [],
}));

it("browses and updates the project on the thread's remote machine", async () => {
  setup();
  scopes.hasRemote = true;
  const thread = scopeThreadRef(EnvironmentId.make("remote"), ThreadId.make("thread-to-repair"));
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openThreadWorkspaceDialog(thread, "project-directory"));
  const input = page.getByRole("combobox");
  await expect.element(input).toHaveValue("/remote/");
  await expect.element(page.getByRole("button", { name: /^Use folder/ })).toBeEnabled();
  await page.getByText("app", { exact: true }).click();
  await expect.element(input).toHaveValue("/remote/app/");
  expect(scopes.browse).toHaveBeenCalledWith({
    environmentId: thread.environmentId,
    input: { partialPath: "/remote/app/" },
  });
  await userEvent.keyboard("{Enter}");
  await expect.element(input).not.toBeInTheDocument();
  expect(scopes.moveWorkspace).toHaveBeenCalledExactlyOnceWith({
    environmentId: thread.environmentId,
    input: {
      threadId: thread.threadId,
      target: { type: "project-directory", path: "/remote/app" },
    },
  });
  expect(scopes.addProject).not.toHaveBeenCalled();
});

it("names each machine's sandbox status in the add-workspace machine list", async () => {
  setup();
  scopes.hasRemote = true;
  scopes.sandboxStatuses = new Map([
    ["local", { state: "awake" }],
    ["remote", { state: "lost" }],
  ]);
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await act(() => openCommandPalette({ open: "add-project" }));
  await expect.element(page.getByText("Build machine", { exact: true })).toBeInTheDocument();
  await expect.element(page.getByText("Sandbox lost", { exact: true })).toBeInTheDocument();
  await expect.element(page.getByText("Awake", { exact: true })).toBeInTheDocument();
});

async function chooseAgent(source = "Browse folder") {
  await act(() => openCommandPalette({ open: "add-project" }));
  await page.getByText("Sandbox", { exact: true }).click();
  await page.getByText(source, { exact: true }).click();
}

// The real palette and Base UI input must agree that confirming composition is typing.
describe("add-project folder", () => {
  it.each([
    { isComposing: true, keyCode: 13 },
    { isComposing: false, keyCode: 229 },
  ])("keeps Enter in the input during composition: %j", async (composition) => {
    setup();
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    await chooseAgent();
    const input = () => page.getByRole("combobox");
    const value = "/workspace/計画";
    await input().fill(value);
    const event = new KeyboardEvent("keydown", {
      key: "Enter",
      bubbles: true,
      cancelable: true,
      ...composition,
    });
    await act(() => input().element().dispatchEvent(event));
    expect(event.defaultPrevented).toBe(false);
    await expect.element(input()).toHaveValue(value);
    await userEvent.keyboard("{Enter}");
    await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();
  });
});

it.each([
  { isBrowsePending: false, leavesInput: true },
  { isBrowsePending: true, leavesInput: false },
])(
  "Tab with nothing to complete in the folder path: %j",
  async ({ isBrowsePending, leavesInput }) => {
    setup(isBrowsePending);
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    await chooseAgent();
    const input = page.getByRole("combobox");
    await input.fill("/workspace/zzz");
    await userEvent.keyboard("{Tab}");
    if (leavesInput) {
      await expect.element(input).not.toHaveFocus();
      expect(page.getByRole("dialog").element().contains(document.activeElement)).toBe(true);
    } else await expect.element(input).toHaveFocus();
    await expect.element(input).toHaveValue("/workspace/zzz");
  },
);

it.each([
  { step: "folder", keys: "", description: /^(?!.*(Ctrl|⌘)).*Add.*Enter/ },
  { step: "highlighted folder", keys: "{ArrowDown}", description: /Add.*(Ctrl|⌘) Enter/ },
])("tells screen readers how to submit the $step step", async ({ keys, description }) => {
  setup();
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await chooseAgent();
  if (keys) await userEvent.keyboard(keys);
  await expect.element(page.getByRole("combobox")).toHaveAccessibleDescription(description);
});

it("saves a folder again even when session history still projects it on the server", async () => {
  const userAction = setup();
  scopes.projects = [
    {
      ...project("app"),
      id: ProjectId.make("/home/user/workspace/app"),
      workspaceRoot: "/home/user/workspace/app",
    },
  ];
  scopes.saved = new Set(["local:/home/user/workspace/app"]);
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await submitProjectAdd("/home/user/workspace/app");
  await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();
  expect(scopes.addProject).not.toHaveBeenCalled();
  scopes.saved = new Set(["remote:/home/user/workspace/app"]);
  await chooseAgent();
  const input = page.getByRole("combobox");
  await expect.element(input).toHaveValue("/home/user/workspace/");
  expect(userAction).toHaveBeenCalledWith("local");
  await input.fill("/home/user/workspace/app");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => scopes.addProject.mock.calls.length).toBe(1);
  expect(scopes.addProject).toHaveBeenCalledWith({
    environmentId: "local",
    folder: "/home/user/workspace/app",
  });
  expect(scopes.openDraft).toHaveBeenCalledWith(
    expect.objectContaining({ environmentId: "local", projectId: "/home/user/workspace/app" }),
  );
});

it("clones a Git URL into the repository's folder in the agent and opens it", async () => {
  setup();
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await chooseAgent("Git URL");
  const input = page.getByRole("combobox");
  await input.fill("git@github.com:acme/app.git");
  await userEvent.keyboard("{Enter}");
  await expect.element(input).toHaveValue("/home/user/workspace/app");
  await userEvent.keyboard("{Enter}");
  await expect.poll(() => scopes.clone.mock.calls.length).toBe(1);
  expect(scopes.clone).toHaveBeenCalledWith({
    environmentId: "local",
    remoteUrl: "git@github.com:acme/app.git",
    folder: "/home/user/workspace/app",
  });
  await expect
    .poll(() => scopes.openDraft.mock.calls[0]?.[0])
    .toEqual(expect.objectContaining({ projectId: "/home/user/workspace/app" }));
});

it("keeps the caret in place when an edit briefly makes the folder path not a path", async () => {
  setup();
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await chooseAgent();
  const input = () => page.getByRole("combobox");
  await input().fill("/workspace/project");
  await userEvent.keyboard("{Home}{ArrowRight}{Backspace}");
  await expect.element(input()).toHaveValue("workspace/project");
  await userEvent.keyboard("/");
  await expect.element(input()).toHaveValue("/workspace/project");
  await userEvent.keyboard("w");
  await expect.element(input()).toHaveValue("/wworkspace/project");
});

async function submitProjectAdd(input: string, draftId?: DraftId) {
  await act(() => openCommandPalette({ open: "add-project", ...(draftId && { draftId }) }));
  await page.getByText("Sandbox", { exact: true }).click();
  await page.getByText("Browse folder", { exact: true }).click();
  await page.getByRole("combobox").fill(input);
  await userEvent.keyboard("{Enter}");
}

async function startLateProjectAdd(input: string, draftId?: DraftId) {
  const finished = Promise.withResolvers<void>();
  scopes.openDraft.mockReturnValue(finished.promise);
  scopes.addProject.mockImplementation(async () => {
    await finished.promise;
    return { _tag: "Success", value: ProjectId.make("added") };
  });
  await submitProjectAdd(input, draftId);
  return async () => {
    await act(async () => {
      finished.resolve();
      await finished.promise;
    });
    expect(scopes.addProject).toHaveBeenCalledOnce();
  };
}

it("keeps a reopened palette open when a folder add finishes late", async () => {
  setup();
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  const finish = await startLateProjectAdd("/workspace/existing");
  const search = page.getByRole("combobox");
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
  await act(() => openCommandPalette());
  await search.fill("another search");

  await finish();
  expect(page.getByTestId("command-palette").element()).toHaveAttribute("data-open");
  expect(search.element()).toHaveValue("another search");
});

it("keeps the view the user went back to when a folder add finishes late", async () => {
  setup();
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  const finish = await startLateProjectAdd("/workspace/existing");
  await page.getByRole("combobox").fill("");
  await expect.element(page.getByText("Browse folder", { exact: true })).toBeVisible();

  await finish();
  expect(page.getByTestId("command-palette").element()).toHaveAttribute("data-open");
  expect(page.getByText("Browse folder", { exact: true }).element()).toBeVisible();
});

it.each(["/", "/?panel=files"])(
  "opens the added folder after navigation to the same page (%s)",
  async (to) => {
    setup();
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);
    const finish = await startLateProjectAdd("/workspace/next");

    await act(() => screen.router!.navigate({ to }));
    await finish();

    expect(scopes.openDraft).toHaveBeenCalledOnce();
  },
);

const environmentId = EnvironmentId.make("local");
const project = (name: string): EnvironmentProject => ({
  id: ProjectId.make(name),
  environmentId,
  title: name,
  workspaceRoot: `/workspace/${name}`,
  repositoryIdentity: null,
  defaultModelSelection: null,
  createdAt: "2026-03-01T00:00:00.000Z",
  updatedAt: "2026-03-01T00:00:00.000Z",
  scripts: [],
});

it.each([
  { selection: [], expected: "added" },
  { selection: ["other"], expected: "other" },
  { selection: ["other", "original"], expected: "original" },
])("keeps the draft's project selection after switching threads (%j)", async (row) => {
  setup();
  const draftId = DraftId.make("draft-adding-project");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(
    scopeProjectRef(environmentId, ProjectId.make("original")),
    draftId,
  );
  store.setPrompt(draftId, "Keep this draft");
  try {
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);
    const finish = await startLateProjectAdd("/workspace/added", draftId);
    await userEvent.keyboard("{Escape}");
    await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();
    await act(() => {
      for (const name of row.selection) moveDraftToProject(draftId, project(name));
    });
    await act(() =>
      screen.router!.navigate({
        to: "/$environmentId/$threadId",
        params: { environmentId, threadId: "another-thread" },
      }),
    );
    await finish();

    expect(screen.router!.state.location.pathname).toBe("/local/another-thread");
    expect(scopes.openDraft).not.toHaveBeenCalled();
    expect(store.getDraftSession(draftId)?.projectId).toBe(row.expected);
  } finally {
    store.clearDraftThread(draftId);
  }
});

it.each([
  { replyOrder: ["older", "newer"], assignments: ["original", "newer"] },
  { replyOrder: ["newer", "older"], assignments: ["newer", "newer"] },
] as const)("uses the newer folder selection when replies arrive %j", async (row) => {
  setup();
  const draftId = DraftId.make("draft-adding-two-projects");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(
    scopeProjectRef(environmentId, ProjectId.make("original")),
    draftId,
  );
  store.setPrompt(draftId, "Keep this draft");
  const pending = {
    older: Promise.withResolvers<{ _tag: "Success"; value: ProjectId }>(),
    newer: Promise.withResolvers<{ _tag: "Success"; value: ProjectId }>(),
  };
  scopes.addProject
    .mockReturnValueOnce(pending.older.promise)
    .mockReturnValueOnce(pending.newer.promise);
  try {
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    for (const name of ["older", "newer"]) {
      await submitProjectAdd(`/workspace/${name}`, draftId);
      await userEvent.keyboard("{Escape}");
      await expect.element(page.getByRole("combobox")).not.toBeInTheDocument();
    }
    for (const [index, name] of row.replyOrder.entries()) {
      await act(async () => {
        pending[name].resolve({ _tag: "Success", value: ProjectId.make(name) });
        await pending[name].promise;
      });
      expect(store.getDraftSession(draftId)?.projectId).toBe(row.assignments[index]);
    }
  } finally {
    store.clearDraftThread(draftId);
  }
});

it.each([
  { second: "a held Enter", path: "/workspace/next", repeat: true, picked: "next", adds: 1 },
  { second: "a corrected path", path: "/workspace/right", repeat: false, picked: "right", adds: 2 },
])("picks the newest folder for the draft after $second", async (row) => {
  setup();
  const draftId = DraftId.make("draft-adding-on-repeat");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(
    scopeProjectRef(environmentId, ProjectId.make("original")),
    draftId,
  );
  store.setPrompt(draftId, "Keep this draft");
  const first = Promise.withResolvers<{ _tag: "Success"; value: ProjectId }>();
  const second = Promise.withResolvers<{ _tag: "Success"; value: ProjectId }>();
  scopes.addProject.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
  try {
    await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
    await submitProjectAdd("/workspace/next", draftId);
    const input = page.getByRole("combobox");
    if (row.path !== "/workspace/next") await input.fill(row.path);
    await act(() =>
      input.element().dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "Enter",
          repeat: row.repeat,
          bubbles: true,
          cancelable: true,
        }),
      ),
    );
    await act(async () => {
      first.resolve({ _tag: "Success", value: ProjectId.make("next") });
      await first.promise;
    });
    if (row.adds === 2) {
      expect(store.getDraftSession(draftId)?.projectId).toBe("original");
      expect(page.getByTestId("command-palette").element()).toHaveAttribute("data-open");
      await act(async () => {
        second.resolve({ _tag: "Success", value: ProjectId.make("right") });
        await second.promise;
      });
    }
    expect(store.getDraftSession(draftId)?.projectId).toBe(row.picked);
    expect(scopes.addProject).toHaveBeenCalledTimes(row.adds);
    await expect.element(input).not.toBeInTheDocument();
  } finally {
    store.clearDraftThread(draftId);
  }
});

it.each([
  {
    submits: ["next", "right"],
    replies: [
      ["next", 0],
      ["right", 1],
    ],
    opens: "right",
  },
  {
    submits: ["next", "right"],
    replies: [
      ["right", 1],
      ["next", 1],
    ],
    opens: "right",
  },
  {
    submits: ["next", "right", "next"],
    replies: [
      ["next", 1],
      ["right", 1],
    ],
    opens: "next",
  },
  {
    submits: ["next", "right", "next"],
    replies: [
      ["right", 0],
      ["next", 1],
    ],
    opens: "next",
  },
] as const)("opens only the newest folder when replies arrive %j", async (row) => {
  setup();
  const pending = new Map<string, PromiseWithResolvers<void>>();
  scopes.addProject.mockImplementation(async (command) => {
    if (!command) throw new Error("Missing add command");
    const reply = Promise.withResolvers<void>();
    pending.set(command.folder, reply);
    await reply.promise;
    return { _tag: "Success", value: ProjectId.make(command.folder) };
  });
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  const [first, ...rest] = row.submits;
  await submitProjectAdd(`/workspace/${first}`);
  for (const name of rest) {
    await page.getByRole("combobox").fill(`/workspace/${name}`);
    await userEvent.keyboard("{Enter}");
  }
  for (const [name, opens] of row.replies) {
    await act(async () => {
      const reply = pending.get(`/workspace/${name}`);
      reply?.resolve();
      await reply?.promise;
    });
    expect(scopes.openDraft).toHaveBeenCalledTimes(opens);
  }
  const creates = scopes.addProject.mock.calls.map(([command]) => command);
  expect(creates).toEqual([
    { environmentId, folder: "/workspace/next" },
    { environmentId, folder: "/workspace/right" },
  ]);
  expect(scopes.openDraft).toHaveBeenLastCalledWith(
    expect.objectContaining({ environmentId, projectId: `/workspace/${row.opens}` }),
  );
});

it("keeps a reopened palette open after a late folder pick", async () => {
  setup();
  const picked = Promise.withResolvers<string>();
  const pickFolder = vi.fn(() => picked.promise);
  using _bridge = stubGlobal("desktopBridge", { pickFolder });
  await using _screen = await render(<CommandPalette>{null}</CommandPalette>);
  await chooseAgent();
  const search = page.getByRole("combobox");
  page
    .getByRole("button", { name: /^Open in / })
    .element()
    .focus();
  await userEvent.keyboard("{Enter}");
  expect(pickFolder).toHaveBeenCalledOnce();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).not.toBeInTheDocument();
  await act(() => openCommandPalette());
  await search.fill("another search");

  await act(async () => {
    picked.resolve("/workspace/picked");
    await picked.promise;
  });
  expect(scopes.addProject).toHaveBeenCalledOnce();
  expect(page.getByTestId("command-palette").element()).toHaveAttribute("data-open");
  expect(search.element()).toHaveValue("another search");
});
