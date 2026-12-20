import { RegistryContext } from "@effect/atom-react";
import type { ExecRequest } from "@paddockai/client";
import type { EnvironmentId, VcsStatusResult } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { act, createContext, useLayoutEffect, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";

type RowProps = {
  readonly icon?: string;
  readonly label: string;
  readonly disabled?: boolean;
  readonly onPress?: () => void;
};

const harness = vi.hoisted(() => ({
  agents: ["agt_two_repos", "agt_single_repo", "agt_asleep"],
  environmentId: "",
  sandbox: new Map<string, string>(),
  stateChecks: [] as string[],
  execs: [] as { environmentId: string; request: ExecRequest }[],
  repositories: new Map<string, string>(),
  threadCwd: "",
  projectId: "",
  repoFolders: new Set<string>(),
  statusCwds: [] as string[],
  dispatched: [] as unknown[],
  rows: new Map<string, RowProps>(),
  sections: new Set<string>(),
  projectionRefs: [] as unknown[],
}));

// Holds a row or text for as long as it is mounted: React skips a child whose props did not
// change, so recording on each render would miss what is still on screen.
function useMounted<T>(mounted: { set: (value: T) => void; delete: (value: T) => void }, value: T) {
  useLayoutEffect(() => {
    mounted.set(value);
    return () => mounted.delete(value);
  });
}

vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({
    goBack: () => {},
    navigate: () => {},
    dispatch: (action: unknown) => harness.dispatched.push(action),
  }),
  StackActions: {
    replace: (name: string, params: unknown) => ({ type: "replace", name, params }),
    push: (name: string, params: unknown) => ({ type: "push", name, params }),
  },
  CommonActions: { navigate: (name: string, params: unknown) => ({ name, params }) },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock("../../../components/ui/Dialog", () => ({ alert: () => {} }));
vi.mock("../../../native/useOpenPullRequest", () => ({
  useOpenPullRequest: () => async () => true,
}));
vi.mock("../../../components/ui/RefreshControl", () => ({ RefreshControl: () => null }));
vi.mock("../../../native/NativeScrollViewMarker", () => ({
  NativeScrollView: (props: { children: ReactNode }) => props.children,
}));
vi.mock("../../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../../components/ui/ScreenContent", () => ({
  ScreenContent: (props: { children: ReactNode }) => props.children,
}));
vi.mock("../../../components/ui/SheetPane", () => ({
  SheetPane: (props: { children: ReactNode }) => props.children,
}));
vi.mock("../../../components/ui/listMetrics", () => ({ groupedListInsets: () => ({}) }));
vi.mock("../../layout/workspace-inspector-sheet", () => ({
  InspectorSheetContext: createContext(null),
}));
vi.mock("../../../components/ui/ListSection", () => ({
  ListSection: (props: { title?: string; children: ReactNode }) => {
    useMounted(
      {
        set: (title: string) => harness.sections.add(title),
        delete: (title: string) => harness.sections.delete(title),
      },
      props.title ?? "",
    );
    return props.children;
  },
}));
vi.mock("../../../components/ui/ListRow", () => ({
  ListRow: (props: RowProps) => {
    useMounted(
      {
        set: (row: RowProps) => harness.rows.set(row.label, row),
        delete: (row: RowProps) => {
          if (harness.rows.get(row.label) === row) harness.rows.delete(row.label);
        },
      },
      props,
    );
    return null;
  },
}));
vi.mock("../../../components/ui/AppText", () => ({
  AppText: (props: { children: ReactNode }) => <p>{props.children}</p>,
}));
vi.mock("./gitSheetComponents", () => ({
  menuItemIconName: () => "circle",
  statusSummary: () => "",
}));
vi.mock("../LinkedPullRequestList", () => ({
  LinkedPullRequestRow: () => null,
  linkedPullRequestKey: () => "",
  useLinkedPullRequestLines: () => [],
}));
vi.mock("../useLinkedPullRequestActions", () => ({
  useLinkedPullRequestActions: () => ({
    canLink: false,
    terminology: { singular: "pull request" },
  }),
}));
vi.mock("../../../state/use-thread-selection", () => ({
  useThreadSelection: () => ({
    selectedThread: { environmentId: harness.environmentId, id: "session-1", branch: null },
    selectedThreadProject: { id: harness.projectId, title: "project" },
    selectedEnvironmentRuntime: null,
  }),
}));
vi.mock("../../../state/use-selected-thread-worktree", () => ({
  useSelectedThreadWorktree: () => ({
    selectedThreadWorktreePath: null,
    selectedThreadCwd: harness.threadCwd,
  }),
}));
vi.mock("../../../state/use-selected-thread-git-state", () => ({
  useSelectedThreadGitState: () => ({ gitOperationLabel: null }),
}));
vi.mock("../../../state/use-selected-thread-git-actions", () => ({
  useSelectedThreadGitActions: () => ({
    canWriteSourceControl: true,
    canChangeThreadBranch: true,
    onRunSelectedThreadGitAction: async () => null,
    refreshSelectedThreadGitStatus: async () => {},
    onPullSelectedThreadBranch: async () => {},
  }),
}));
vi.mock("../../../state/use-thread-detail", () => ({
  useQuietThreadStructure: (ref: unknown) => {
    harness.projectionRefs.push(ref);
    return null;
  },
}));
vi.mock("../../../state/filesystem", async () => {
  const reactivity = await import("effect/reactivity");
  const denied = reactivity.Atom.make(false);
  return {
    filesystemEnvironment: {
      taskFolder: () => {
        throw new Error("An agent thread has no task folder");
      },
      addTaskFolderRepository: { permissionAtom: () => denied },
    },
  };
});
vi.mock("../../../state/use-atom-command", () => ({ useAtomCommand: () => async () => null }));
vi.mock("../../../state/vcs", () => ({
  vcsEnvironment: {
    status: ({ input }: { input: { cwd: string } }) => {
      harness.statusCwds.push(input.cwd);
      return statusAtom(input.cwd);
    },
  },
}));
vi.mock("../../../lib/appState", () => ({ isAppActive: () => true }));
vi.mock("../../../state/atom-registry", async () => {
  const reactivity = await import("effect/reactivity");
  return { appAtomRegistry: reactivity.AtomRegistry.make() };
});
vi.mock("../../../state/agents", async () => {
  const reactivity = await import("effect/reactivity");
  const access = reactivity.Atom.make({
    canReadFiles: true,
    canWriteFiles: true,
    canOperateThreads: true,
    canUseTerminal: true,
    isPending: false,
    error: null,
  });
  return {
    agentDirectoryAtom: reactivity.Atom.make(
      reactivity.AsyncResult.success(
        harness.agents.map((environmentId) => ({ environmentId, label: environmentId })),
      ),
    ),
    agentAccessAtom: () => access,
    agentScopeAtom: reactivity.Atom.family(() =>
      reactivity.Atom.make({ signal: new AbortController().signal }),
    ),
    isAgentAtom: (environmentId: string | null) =>
      reactivity.Atom.make(environmentId !== null && harness.agents.includes(environmentId)),
  };
});
vi.mock("../../../state/paddockClient", () => ({
  whenPaddockClient: () => new Promise(() => {}),

  readPaddockClient: () => ({
    agent: (environmentId: string) => ({
      get: async () => {
        harness.stateChecks.push(environmentId);
        return { sandbox: { state: harness.sandbox.get(environmentId) ?? "awake" } };
      },
    }),
  }),
}));
vi.mock("../../../padcodeApi", () => ({
  isPadcodeApiError: () => false,
  fetchAgents: async () =>
    harness.agents.map((environmentId) => {
      harness.stateChecks.push(environmentId);
      return {
        id: environmentId,
        sandbox: { state: harness.sandbox.get(environmentId) ?? "awake" },
      };
    }),
  execInAgent: async (environmentId: string, request: ExecRequest) => {
    harness.execs.push({ environmentId, request });
    return { exitCode: 0, stdout: harness.repositories.get(request.cwd ?? "") ?? "", stderr: "" };
  },
}));

const statusAtoms = new Map<string, Atom.Atom<AsyncResult.AsyncResult<VcsStatusResult>>>();
function statusAtom(cwd: string) {
  let atom = statusAtoms.get(cwd);
  if (atom === undefined) {
    const isRepo = harness.repoFolders.has(cwd);
    atom = Atom.make(
      AsyncResult.success({
        isRepo,
        refName: isRepo ? "main" : null,
        isDefaultRef: true,
        hasPrimaryRemote: false,
        hasWorkingTreeChanges: false,
        workingTree: { files: [], insertions: 0, deletions: 0 },
        aheadCount: 0,
        behindCount: 0,
        pr: null,
      } as unknown as VcsStatusResult),
    );
    statusAtoms.set(cwd, atom);
  }
  return atom;
}

import { appAtomRegistry } from "../../../state/atom-registry";
import { padcodeAuthAtom } from "../../../state/padcodeAuthState";
import { sandboxActivity } from "../../../state/sandboxActivity";
import { GitOverviewSheet } from "./GitOverviewSheet";

const roots: Array<ReturnType<typeof createRoot>> = [];

afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  vi.useRealTimers();
});

function openSheet(
  agent: string,
  folder: {
    readonly cwd: string;
    readonly scan: string;
    readonly isRepo?: boolean;
    readonly projectId?: string;
  },
  repository?: { readonly repositoryCwd: string; readonly repositoryName: string },
) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  appAtomRegistry.set(padcodeAuthAtom, {
    status: "signedIn",
    me: {
      userId: "user",
      email: "user@example.test",
      projectId: "prj",
      paddockBaseUrl: "https://example.test",
    },
  });
  harness.environmentId = agent;
  harness.threadCwd = folder.cwd;
  harness.projectId = folder.projectId ?? folder.cwd;
  harness.repositories.set(harness.projectId, folder.scan);
  if (folder.isRepo) harness.repoFolders.add(folder.cwd);
  const container = document.createElement("div");
  const root = createRoot(container);
  roots.push(root);
  act(() =>
    root.render(
      <RegistryContext value={appAtomRegistry}>
        <GitOverviewSheet
          route={{ params: { environmentId: agent, threadId: "session-1", ...repository } }}
        />
      </RegistryContext>,
    ),
  );
  return {
    press: (label: string) => act(() => harness.rows.get(label)!.onPress!()),
    text: () => container.textContent ?? "",
  };
}

it("lists an agent project's repositories and switches the Git controls to the one picked", async () => {
  harness.repoFolders.add("/home/user/workspace/project/web");
  const sheet = openSheet("agt_two_repos", {
    cwd: "/home/user/workspace/project",
    scan: "./api/.git\n./web/.git\n",
  });

  expect(harness.sections.has("Repositories")).toBe(true);
  expect(harness.rows.get("Other repositories…")).toBeDefined();
  expect(harness.rows.get("Commit")).toBeUndefined();
  expect(harness.projectionRefs.every((ref) => ref === null)).toBe(true);

  sheet.press("Other repositories…");
  await vi.waitFor(() => expect(harness.rows.get("web")).toBeDefined());
  expect(harness.rows.get("api")).toBeDefined();
  expect(harness.execs.at(-1)).toMatchObject({
    environmentId: "agt_two_repos",
    request: { cwd: "/home/user/workspace/project" },
  });

  sheet.press("web");
  expect(harness.dispatched.at(-1)).toEqual({
    type: "replace",
    name: "GitOverview",
    params: {
      environmentId: "agt_two_repos",
      threadId: "session-1",
      repositoryCwd: "/home/user/workspace/project/web",
      repositoryName: "web",
    },
  });
  await vi.waitFor(() => expect(harness.rows.get("web")?.icon).toBe("folder"));

  openSheet(
    "agt_two_repos",
    { cwd: "/home/user/workspace/project", scan: "./api/.git\n./web/.git\n" },
    { repositoryCwd: "/home/user/workspace/project/web", repositoryName: "web" },
  );
  expect(harness.statusCwds).toContain("/home/user/workspace/project/web");
  await vi.waitFor(() => expect(harness.rows.get("Remove from this thread")).toBeDefined());
  expect(harness.rows.get("Commit")).toBeDefined();
});

it("keeps a repository thread folder's own controls without a row for it", async () => {
  const sheet = openSheet("agt_single_repo", {
    cwd: "/home/user/workspace/solo",
    projectId: "/home/user/workspace",
    scan: "./solo/.git\n./web/.git\n",
    isRepo: true,
  });

  expect(harness.statusCwds).toContain("/home/user/workspace/solo");
  expect(harness.rows.get("Commit")).toBeDefined();
  expect(harness.rows.get("Branches & worktrees")?.disabled).toBe(false);
  expect(harness.sections.has("Repositories")).toBe(true);
  expect([...harness.rows.values()].filter((row) => row.icon === "folder")).toEqual([]);

  sheet.press("Other repositories…");
  await vi.waitFor(() => expect(harness.rows.get("web")).toBeDefined());
  expect(harness.rows.get("solo")).toBeUndefined();
});

it("does not wake a sleeping sandbox to list repositories, and lists them once it is awake", async () => {
  const agent = "agt_asleep";
  harness.sandbox.set(agent, "sleeping");
  const sheet = openSheet(agent, {
    cwd: "/home/user/workspace/sleepy",
    scan: "./api/.git\n./web/.git\n",
  });

  sheet.press("Other repositories…");
  await vi.waitFor(() => expect(harness.stateChecks).toContain(agent));
  expect(sheet.text()).toContain("Loading repositories…");
  expect(harness.execs.filter((exec) => exec.environmentId === agent)).toEqual([]);

  harness.sandbox.set(agent, "awake");
  // Paddock's next report (the tracker reads every state at most once a minute) says awake.
  act(() => sandboxActivity.observe(agent as EnvironmentId, "awake"));
  await vi.waitFor(() => expect(harness.rows.get("web")).toBeDefined());
  expect(harness.rows.get("api")).toBeDefined();
  expect(harness.execs.filter((exec) => exec.environmentId === agent)).toHaveLength(1);
});
