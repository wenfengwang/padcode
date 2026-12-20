import * as NodeModule from "node:module";
import { workspaceDetailRouter } from "../layout/workspace/workspace-detail-selection";
import type { NavigationState } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import { act, Children, createElement, isValidElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  projects: [] as string[],
  savedFolderKeys: new Set<string>(),
  agentAddedProjectKeysAtom: {},
  createDraft: vi.fn(() => "prompt-draft"),
  existingProjects: [] as {
    environmentId: string;
    id: string;
    title: string;
    workspaceRoot: string;
    repositoryIdentity?: { canonicalKey: string };
  }[],
  createResult: null as Promise<unknown> | null,
  lookupRepository: vi.fn(),
  clone: vi.fn(),
  waitForProject: vi.fn(),
  dispatch: vi.fn(),
  alert: vi.fn(),
  navigationState: undefined as NavigationState | undefined,
  environments: [{ environmentId: "environment", environmentLabel: "Environment" }],
  agentDirectoryAtom: {},
  gitHubStatusAtom: {},
}));

const WORKSPACE = "/home/user/workspace";

function loadRouters() {
  const requireNavigation = NodeModule.createRequire(
    NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
  );
  return requireNavigation("@react-navigation/routers") as {
    StackRouter: typeof import("@react-navigation/native").StackRouter;
    StackActions: typeof import("@react-navigation/native").StackActions;
    CommonActions: typeof import("@react-navigation/native").CommonActions;
  };
}

vi.mock("@effect/atom-react", async (original) => {
  const actual = await original<typeof import("@effect/atom-react")>();
  return {
    ...actual,
    useAtomValue: (atom: Parameters<typeof actual.useAtomValue>[0]) =>
      atom === state.agentDirectoryAtom
        ? AsyncResult.success(
            state.environments.map(({ environmentId, environmentLabel }) => ({
              environmentId,
              displayName: environmentLabel,
            })),
          )
        : atom === state.agentAddedProjectKeysAtom
          ? state.savedFolderKeys
          : atom === state.gitHubStatusAtom
            ? AsyncResult.success({ connected: false, needsReconnect: false })
            : actual.useAtomValue(atom),
  };
});
vi.mock("../../state/agents", () => ({ agentDirectoryAtom: state.agentDirectoryAtom }));
vi.mock("../../state/agentFiles", () => ({
  useAgentAccess: () => ({ canWriteFiles: true, canReadFiles: true, canOperateThreads: true }),
  readAgentAccess: () => ({ canWriteFiles: true, canReadFiles: true, canOperateThreads: true }),
}));
vi.mock("../../state/github", () => ({ gitHubStatusAtom: state.gitHubStatusAtom }));
vi.mock("../../state/workspaceCommands", () => ({
  agentWorkspaceCommands: {
    lookupGitHubRepository: ({ repository }: { repository: string }) =>
      state.lookupRepository(repository),
    clone: (input: unknown) => state.clone(input),
  },
}));
vi.mock("../../state/sandboxActivity", () => ({ sandboxActivity: { userAction: vi.fn() } }));
vi.mock("../layout/workspace/useSelectWorkspaceDetail", async () => {
  const { selectWorkspaceDetail } = await import("../layout/workspace/workspace-detail-selection");
  return {
    useSelectWorkspaceDetail: () => (detail: Parameters<typeof selectWorkspaceDetail>[0]) =>
      state.dispatch(selectWorkspaceDetail(detail)),
  };
});
vi.mock("../../native/StackHeader", () => ({
  nativeHeaderScrollEdgeEffects: () => undefined,
}));
vi.mock("../../components/ui/NavigationRow", () => ({ NavigationRow: "NavigationRow" }));
vi.mock("../../components/ui/Button", () => ({ Button: "Button" }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: "ScrollView" }));
vi.mock("../settings/components/SettingsScreen", () => ({ SettingsScreen: "SettingsScreen" }));
vi.mock("../../components/ui/ThemedSwitch", () => ({ ThemedSwitch: "Switch" }));
vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  ActivityIndicator: "ActivityIndicator",
  Alert: { alert: state.alert },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  View: "View",
}));
vi.mock("@react-navigation/native", () => ({
  useRoute: () => state.navigationState?.routes[state.navigationState.index],
  useNavigation: () => ({
    dispatch: state.dispatch,
    getState: () =>
      state.navigationState ?? {
        index: 4,
        routes: [
          { key: "home", name: "Home" },
          { key: "draft", name: "Thread", params: { draft: {} } },
          { key: "picker", name: "NewTaskProject" },
          { key: "add", name: "AddProject" },
          { key: "local", name: "AddProjectLocal" },
        ],
      },
  }),
  CommonActions: { reset: (input: unknown) => input },
  StackActions: {
    push: (name: string, params: unknown) => ({ type: "PUSH", payload: { name, params } }),
  },
}));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ bottom: 0 }),
}));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: "SymbolView" }));
vi.mock("../../components/ui/AppText", () => ({ AppText: "Text", AppTextInput: "TextInput" }));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: "EnvironmentMachineSymbol",
}));
vi.mock("../../components/ui/ErrorBanner", () => ({ ErrorBanner: "ErrorBanner" }));
vi.mock("./SourceControlIcon", () => ({ SourceControlIcon: "SourceControlIcon" }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "project" }));
vi.mock("../../state/session", () => ({
  useEnvironmentScope: () => false,
  readEnvironmentScope: () => false,
}));
vi.mock("../../state/entities", () => ({
  useProjects: () => state.existingProjects,
  useProject: () => null,
  useQuietThreadShell: () => null,
  waitForProject: state.waitForProject,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: (command: unknown) => command }));
vi.mock("../../state/use-thread-outbox", () => ({ threadHasQueuedMessages: () => false }));
// Only filesystem.browse of `~` answers, with the host's home as its parentPath.
vi.mock("../../state/use-atom-query-runner", () => ({
  useAtomQueryRunner:
    () =>
    ({ input }: { input?: { partialPath?: string } }) =>
      Promise.resolve(
        input?.partialPath === "~"
          ? AsyncResult.success({ parentPath: "/home/tester", entries: [] })
          : undefined,
      ),
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({ data: null }) }));
vi.mock("../settings/MachinesSection", () => ({
  NO_MACHINES: { machines: [], isPending: false, error: null, creating: false },
}));
vi.mock("../../state/filesystem", () => ({ filesystemEnvironment: {} }));
vi.mock("../../state/sourceControl", () => ({
  sourceControlEnvironment: {
    discovery: (input: unknown) => input,
  },
}));
vi.mock("../../state/projects", () => ({
  agentAddedProjectKeysAtom: state.agentAddedProjectKeysAtom,
  projectEnvironment: {},
  agentProjectCommands: {
    addFolder: ({ folder }: { folder: string }) => {
      state.projects.push(folder);
      return state.createResult ?? Promise.resolve(AsyncResult.success(folder));
    },
  },
}));

vi.mock("../../state/use-composer-drafts", () => ({
  waitForComposerDraftsLoaded: async () => {},
  createNewTaskDraft: state.createDraft,
  setComposerDraftText: () => {},
}));

import {
  AddProjectDestinationScreen,
  AddProjectLocalFolderScreen,
  AddProjectRepositoryScreen,
  AddProjectSourceScreen,
} from "./AddProjectScreen";
import { AddProjectSourceRoute } from "./AddProjectSourceRoute";

function findAction(
  node: ReactNode,
  label: string,
  includeDisabled = false,
): (() => unknown) | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const action = findAction(child, label, includeDisabled);
      if (action) return action;
    }
    return null;
  }
  if (
    !isValidElement<{
      label?: string;
      title?: string;
      onPress?: () => unknown;
      disabled?: boolean;
      children?: ReactNode;
    }>(node)
  ) {
    return null;
  }
  if ((node.props.label ?? node.props.title) === label) {
    return node.props.disabled && !includeDisabled ? null : (node.props.onPress ?? null);
  }
  return findAction(node.props.children, label, includeDisabled);
}

const mountedRoots: ReturnType<typeof createRoot>[] = [];
afterEach(() => {
  for (const root of mountedRoots.splice(0)) act(() => root.unmount());
});
function renderScreen(render: () => ReactNode) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  mountedRoots.push(root);
  let screen: ReactNode;
  function Observer() {
    screen = render();
    return null;
  }
  act(() => root.render(createElement(Observer)));
  return screen;
}

it.each([
  { name: "Back after two submissions in one render", repeatSubmit: true, unmount: true },
  { name: "Back before the screen unmounts" },
  { name: "editing the repository name", edit: ["example/corrected"] },
  { name: "batched edits back to the original name", edit: ["example/corrected", "example/slow"] },
  { name: "a change to the repository route parameters", changeParams: true },
  { name: "submitting from a render with stale route parameters", replaceBeforeSubmit: true },
])(
  "ignores a pending repository reply after $name",
  async ({ repeatSubmit, unmount, changeParams, replaceBeforeSubmit, edit }) => {
    const repository = AsyncResult.success({
      provider: "github",
      nameWithOwner: "example/slow",
      url: "https://github.com/example/slow",
      sshUrl: "git@github.com:example/slow.git",
    });
    const lookup = Promise.withResolvers<typeof repository>();
    const duplicateLookup = Promise.withResolvers<typeof repository>();
    state.lookupRepository
      .mockReset()
      .mockReturnValueOnce(lookup.promise)
      .mockReturnValue(duplicateLookup.promise);
    state.dispatch.mockReset();
    state.environments = [{ environmentId: "environment", environmentLabel: "Environment" }];
    const flow = mountProjectFlow(false, false, false, "AddProjectRepository");
    flow.setParams({ environmentId: "environment", source: "github" });
    let screen: ReactNode;
    function RepositoryScreen() {
      screen = AddProjectRepositoryScreen({ environmentId: "environment", source: "github" });
      return null;
    }
    function withRepositoryInput(
      node: ReactNode,
      action: (input: {
        onChangeText: (value: string) => void;
        onSubmitEditing: () => void;
      }) => void,
    ): void {
      Children.forEach(node, (child) => {
        if (
          !isValidElement<{
            children?: ReactNode;
            onChangeText?: (value: string) => void;
            onSubmitEditing?: () => void;
          }>(child)
        ) {
          return;
        }
        const { onChangeText, onSubmitEditing } = child.props;
        if (onChangeText && onSubmitEditing) {
          action({ onChangeText, onSubmitEditing });
        } else {
          withRepositoryInput(child.props.children, action);
        }
      });
    }
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const root = createRoot(document.createElement("div"));
    mountedRoots.push(root);
    await act(() => root.render(createElement(RepositoryScreen)));
    await act(() => withRepositoryInput(screen, (input) => input.onChangeText("example/slow")));
    const submit = findAction(screen, "Lookup repository");
    if (!submit) throw new Error("Repository lookup action missing");
    try {
      if (replaceBeforeSubmit) flow.setParams({ source: "gitlab" });
      await act(() => {
        if (repeatSubmit) {
          withRepositoryInput(screen, (input) => input.onSubmitEditing());
        }
        void submit();
      });
      if (!replaceBeforeSubmit) {
        expect(state.lookupRepository).toHaveBeenCalledWith("example/slow");
        if (edit) {
          await act(() =>
            withRepositoryInput(screen, (input) => {
              for (const value of edit) input.onChangeText(value);
            }),
          );
        } else if (changeParams) {
          flow.setParams({ source: "gitlab" });
        } else {
          flow.back();
        }
      }
      if (unmount) await act(() => root.render(null));
      await act(async () => {
        lookup.resolve(repository);
        duplicateLookup.resolve(repository);
        await lookup.promise;
      });
      expect(state.dispatch).not.toHaveBeenCalled();
      expect(state.lookupRepository).toHaveBeenCalledTimes(replaceBeforeSubmit ? 0 : 1);
      if (edit) {
        const submitCorrected = findAction(screen, "Lookup repository");
        expect(submitCorrected).not.toBeNull();
        await act(async () => {
          await submitCorrected?.();
        });
        expect(state.lookupRepository).toHaveBeenCalledTimes(2);
        expect(state.lookupRepository).toHaveBeenLastCalledWith(edit.at(-1));
      }
    } finally {
      state.navigationState = undefined;
      state.dispatch.mockReset();
    }
  },
);

function mountProjectFlow(
  withDraft: boolean,
  withChooser = true,
  withPullRequest = false,
  screenName = "AddProjectLocal",
) {
  const { StackRouter, StackActions, CommonActions } = loadRouters();
  const base = StackRouter({});
  const router = { ...base, ...workspaceDetailRouter(base) };
  const options = {
    routeNames: [
      "Home",
      "Thread",
      "PullRequest",
      "PullRequestFile",
      "NewTaskProject",
      "AddProject",
      "AddProjectRepository",
      "AddProjectLocal",
      "AddProjectNew",
      "AddProjectDestination",
    ],
    routeParamList: {},
    routeGetIdList: {},
  };
  let current = router.getInitialState(options);
  const home = current.routes[0]!;
  const apply = (action: Parameters<typeof router.getStateForAction>[1]) => {
    const next = router.getStateForAction(current, action, options);
    if (!next || next.stale !== false) throw new Error("Navigation action rejected");
    current = next;
    state.navigationState = current;
  };
  if (withPullRequest) {
    apply(StackActions.push("PullRequest", { number: 123 }));
    apply(StackActions.push("PullRequestFile", { path: "file.ts" }));
  }
  const underlyingRoutes = current.routes;
  if (withDraft) {
    apply(StackActions.push("Thread", { draft: { projectId: "previous-project" } }));
  }
  const draftKey = withDraft ? current.routes[current.index]!.key : null;
  for (const name of [...(withChooser ? ["NewTaskProject"] : []), "AddProject", screenName]) {
    apply(StackActions.push(name));
  }
  state.navigationState = current;
  state.dispatch.mockImplementation((action) =>
    apply(
      action.type === "PUSH" || action.type === "SELECT_WORKSPACE_DETAIL"
        ? action
        : CommonActions.reset(action),
    ),
  );
  return {
    home,
    draftKey,
    underlyingRoutes,
    flowRoutes: current.routes.slice(underlyingRoutes.length),
    getState: () => current,
    back: () => apply(StackActions.pop()),
    setParams: (params: object) => apply(CommonActions.setParams(params)),
    push: (name: string) => apply(StackActions.push(name)),
  };
}

describe("add project source environment", () => {
  it("keeps a manual agent selection when the requested agent is listed later", async () => {
    state.dispatch.mockReset();
    const navigation = mountProjectFlow(false, true, false, "AddProject");
    state.environments = [
      { environmentId: "another-environment", environmentLabel: "Another environment" },
      { environmentId: "third-environment", environmentLabel: "Third environment" },
    ];
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const root = createRoot(document.createElement("div"));
    let screen: ReactNode;
    function SourceObserver() {
      screen = AddProjectSourceScreen({ environmentId: "environment" });
      return null;
    }
    try {
      await act(() => root.render(createElement(SourceObserver)));
      expect(navigation.getState().routes.at(-1)?.name).toBe("AddProject");
      const select = findAction(screen, "Third environment");
      if (!select) throw new Error("Agent selection missing");
      await act(() => select());
      state.environments = [
        { environmentId: "environment", environmentLabel: "Environment" },
        ...state.environments,
      ];
      await act(() => root.render(createElement(SourceObserver)));
      const local = findAction(screen, "Local folder");
      if (!local) throw new Error("Local folder action missing");
      local();
      expect(navigation.getState().routes.at(-1)).toMatchObject({
        name: "AddProjectLocal",
        params: { environmentId: "third-environment" },
      });
    } finally {
      await act(() => root.unmount());
      state.environments = [{ environmentId: "environment", environmentLabel: "Environment" }];
    }
  });

  it("follows warm environment requests while preserving manual selection between requests", async () => {
    state.dispatch.mockReset();
    const navigation = mountProjectFlow(false, true, false, "AddProject");
    state.environments = [
      { environmentId: "environment", environmentLabel: "Environment" },
      { environmentId: "another-environment", environmentLabel: "Another environment" },
    ];
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const root = createRoot(document.createElement("div"));
    let actions: { local: () => unknown; selectEnvironment: () => unknown } | undefined;
    function SourceRouteObserver(props: { environmentId?: string | string[] }) {
      const route = AddProjectSourceRoute({ route: { params: props } });
      const screen = AddProjectSourceScreen(route.props);
      const local = findAction(screen, "Local folder");
      const selectEnvironment = findAction(screen, "Environment");
      if (!local || !selectEnvironment) throw new Error("Source actions missing");
      actions = { local, selectEnvironment };
      return null;
    }
    const openLocalFolder = (environmentId: string) => {
      state.dispatch.mockClear();
      actions!.local();
      expect(navigation.getState().routes.at(-1)).toMatchObject({
        name: "AddProjectLocal",
        params: { environmentId },
      });
      navigation.back();
    };
    try {
      await act(() =>
        root.render(createElement(SourceRouteObserver, { environmentId: "environment" })),
      );
      openLocalFolder("environment");
      await act(() =>
        root.render(createElement(SourceRouteObserver, { environmentId: "another-environment" })),
      );
      openLocalFolder("another-environment");
      await act(() => actions!.selectEnvironment());
      await act(() =>
        root.render(createElement(SourceRouteObserver, { environmentId: ["another-environment"] })),
      );
      openLocalFolder("environment");
      await act(() =>
        root.render(createElement(SourceRouteObserver, { environmentId: "environment" })),
      );
      await act(() =>
        root.render(createElement(SourceRouteObserver, { environmentId: "another-environment" })),
      );
      openLocalFolder("another-environment");
    } finally {
      await act(() => root.unmount());
      state.environments = [{ environmentId: "environment", environmentLabel: "Environment" }];
    }
  });
});

it("clones into the repository's folder in the agent, then opens a draft there", async () => {
  state.navigationState = undefined;
  state.dispatch.mockReset();
  state.waitForProject.mockReset().mockResolvedValue({ id: `${WORKSPACE}/app` });
  state.clone
    .mockReset()
    .mockImplementation(async ({ folder }: { folder: string }) => AsyncResult.success(folder));
  const submit = findAction(
    renderScreen(() =>
      AddProjectDestinationScreen({
        environmentId: "environment",
        remoteUrl: "https://github.com/acme/app.git",
        repositoryTitle: "acme/app",
        repositoryName: "app",
      }),
    ),
    "Clone repository",
  );
  if (!submit) throw new Error("Clone workspace action missing");
  await act(async () => void (await submit()));
  expect(state.clone).toHaveBeenCalledExactlyOnceWith({
    environmentId: "environment",
    remoteUrl: "https://github.com/acme/app.git",
    folder: `${WORKSPACE}/app`,
  });
  expect(state.waitForProject).toHaveBeenCalledWith(
    { environmentId: "environment", projectId: `${WORKSPACE}/app` },
    15_000,
  );
  expect(state.dispatch).toHaveBeenCalled();
});

describe("local project navigation", () => {
  function setup() {
    state.navigationState = undefined;
    state.projects = [];
    state.dispatch.mockReset();
    state.alert.mockReset();
    state.waitForProject.mockReset();
    const created = Promise.withResolvers<ReturnType<typeof AsyncResult.success<string>>>();
    const projected = Promise.withResolvers<unknown>();
    state.createResult = created.promise;
    state.waitForProject.mockReturnValue(projected.promise);
    const submit = findAction(
      renderScreen(() => AddProjectLocalFolderScreen({ environmentId: "environment" })),
      "Add folder",
    );
    if (!submit) throw new Error("Add workspace action missing");
    return { created, projected, submit };
  }

  it("keeps navigation in place and explains a project projection timeout", async () => {
    const { created, projected, submit } = setup();
    const submission = submit();
    created.resolve(AsyncResult.success(WORKSPACE));
    projected.resolve(null);
    await submission;

    expect(state.projects).toEqual([WORKSPACE]);
    expect(state.dispatch).not.toHaveBeenCalled();
    expect(state.alert).toHaveBeenCalledExactlyOnceWith(
      "Folder saved",
      "The folder was saved. It will appear here when this device reconnects.",
    );
  });

  it("does not replace a reopened flow when the previous submission finishes", async () => {
    const { created, projected, submit } = setup();
    const navigation = mountProjectFlow(false);
    const submission = submit();
    created.resolve(AsyncResult.success(WORKSPACE));
    await created.promise;
    navigation.back();
    navigation.push("AddProjectLocal");
    const remaining = navigation.getState();
    projected.resolve({ environmentId: "environment", id: WORKSPACE });
    await submission;

    expect(state.projects).toEqual([WORKSPACE]);
    expect(navigation.getState()).toEqual(remaining);
    expect(state.dispatch).not.toHaveBeenCalled();
  });

  it("does not replace a warm-linked flow sharing the original route key", async () => {
    const { created, projected, submit } = setup();
    const navigation = mountProjectFlow(false);
    const submission = submit();
    created.resolve(AsyncResult.success(WORKSPACE));
    await created.promise;
    const originalKey = navigation.getState().routes.at(-1)!.key;
    navigation.setParams({ environmentId: "other-environment" });
    const remaining = navigation.getState();
    expect(remaining.routes.at(-1)!.key).toBe(originalKey);
    projected.resolve({ environmentId: "environment", id: WORKSPACE });
    await submission;

    expect(navigation.getState()).toEqual(remaining);
    expect(state.dispatch).not.toHaveBeenCalled();
  });

  it.each([
    { origin: "Thread", withDraft: true, withChooser: true },
    { origin: "NewTaskProject", withDraft: false, withChooser: true },
    { origin: "AddProject", withDraft: false, withChooser: false },
  ])(
    "waits for projection then selects the draft from $origin",
    async ({ withDraft, withChooser }) => {
      const { created, projected, submit } = setup();
      const navigation = mountProjectFlow(withDraft, withChooser, true);
      const before = navigation.getState();
      const submission = submit();
      created.resolve(AsyncResult.success(WORKSPACE));
      await created.promise;
      expect(state.projects).toEqual([WORKSPACE]);
      expect(navigation.getState()).toBe(before);
      projected.resolve({ environmentId: "environment", id: WORKSPACE });
      await submission;
      expect(state.dispatch).toHaveBeenCalledTimes(1);
      expect(navigation.getState().routes.map((route) => route.name)).toEqual(["Home", "Thread"]);
      expect(navigation.getState().routes[1]?.params).toEqual({
        draft: {
          environmentId: "environment",
          projectId: WORKSPACE,
          title: "workspace",
        },
      });
      navigation.back();
      expect(navigation.getState().routes).toEqual([navigation.home]);
    },
  );
});

describe("local folder path", () => {
  function findPathInput(
    node: ReactNode,
  ): { value: string; onChangeText: (value: string) => void } | null {
    if (Array.isArray(node)) {
      for (const child of node) {
        const input = findPathInput(child);
        if (input) return input;
      }
      return null;
    }
    if (
      !isValidElement<{
        value?: string;
        onChangeText?: (value: string) => void;
        onSubmit?: () => void;
        children?: ReactNode;
      }>(node)
    ) {
      return null;
    }
    const { value, onChangeText, onSubmit } = node.props;
    if (typeof value === "string" && onChangeText && onSubmit) return { value, onChangeText };
    return findPathInput(node.props.children);
  }

  function mountLocalFolder(forSession = false) {
    state.environments = [
      { environmentId: "environment", environmentLabel: "Environment" },
      { environmentId: "another-environment", environmentLabel: "Another environment" },
    ];
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const root = createRoot(document.createElement("div"));
    const renderedPaths: string[] = [];
    let input: ReturnType<typeof findPathInput> = null;
    let submit: (() => unknown) | null = null;
    function LocalFolderObserver(props: { environmentId?: string }) {
      const screen = AddProjectLocalFolderScreen({ ...props, forSession });
      input = findPathInput(screen);
      submit = findAction(screen, forSession ? "Use folder" : "Add folder");
      if (input) renderedPaths.push(input.value);
      return null;
    }
    return {
      renderedPaths,
      submit: () => act(async () => void (await submit?.())),
      get path() {
        return input?.value;
      },
      type: (value: string) => act(() => input!.onChangeText(value)),
      render: (environmentId?: string) =>
        act(() => root.render(createElement(LocalFolderObserver, { environmentId }))),
      [Symbol.asyncDispose]: async () => {
        await act(() => root.unmount());
        state.environments = [{ environmentId: "environment", environmentLabel: "Environment" }];
      },
    };
  }

  it("starts a draft in an arbitrary folder without registering it as a saved folder", async () => {
    state.projects = [];
    state.waitForProject.mockClear();
    const navigation = mountProjectFlow(false, true);
    await using screen = mountLocalFolder(true);
    await screen.render("another-environment");
    await screen.type("/src/tools/../app/");
    await screen.submit();
    expect(state.projects).toEqual([]);
    expect(state.waitForProject).not.toHaveBeenCalled();
    expect(state.createDraft).toHaveBeenCalledWith({
      environmentId: "another-environment",
      projectId: "/src/app",
    });
    expect(navigation.getState().routes.at(-1)).toMatchObject({
      name: "Thread",
      params: {
        draft: {
          environmentId: "another-environment",
          projectId: "/src/app",
          draftId: "prompt-draft",
        },
      },
    });
  });

  it("shows the new host's default path on the first render after the host changes", async () => {
    await using screen = mountLocalFolder();
    await screen.render("environment");
    await screen.type("/work/edited");
    screen.renderedPaths.length = 0;

    await screen.render("another-environment");

    expect(screen.renderedPaths).not.toContain("/work/edited");
    expect(screen.path).toBe(`${WORKSPACE}/`);
  });

  it("keeps each host's typed path when switching between hosts", async () => {
    await using screen = mountLocalFolder();
    await screen.render("environment");
    await screen.type("/work/a");
    await screen.render("another-environment");
    await screen.type("~/b");

    await screen.render("environment");
    expect(screen.path).toBe("/work/a");
    await screen.render("another-environment");
    expect(screen.path).toBe("~/b");
  });

  it("keeps a typed path when the default host drops out and comes back", async () => {
    await using screen = mountLocalFolder();
    const listed = state.environments;
    await screen.render();
    expect(screen.path).toBe(`${WORKSPACE}/`);
    await screen.type("~/code/app");

    state.environments = listed.filter(({ environmentId }) => environmentId === "environment");
    await screen.render();
    expect(screen.path).toBe(`${WORKSPACE}/`);

    state.environments = listed;
    await screen.render();
    expect(screen.path).toBe("~/code/app");
  });

  it("opens a saved home-relative folder and can save it again while its sessions remain", async () => {
    state.projects = [];
    state.createResult = null;
    const path = "/home/tester/projects/bike-documents";
    state.savedFolderKeys = new Set([`environment:${path}`, `another-environment:${path}`]);
    state.existingProjects = [
      {
        environmentId: "environment",
        id: path,
        title: "bike-documents",
        workspaceRoot: path,
      },
    ];
    state.waitForProject.mockReset().mockResolvedValue(state.existingProjects[0]);
    try {
      await using screen = mountLocalFolder();
      const saved = mountProjectFlow(false);
      await screen.render("environment");
      await screen.type("~/projects/bike-documents/");
      await screen.submit();
      const destination = {
        name: "Thread",
        params: { draft: { environmentId: "environment", projectId: path } },
      };
      expect(saved.getState().routes.at(-1)).toMatchObject(destination);
      expect(state.projects).toEqual([]);

      state.savedFolderKeys = new Set([`another-environment:${path}`]);
      const unsaved = mountProjectFlow(false);
      await screen.render("environment");
      await screen.submit();
      expect(state.projects).toEqual([path]);
      expect(unsaved.getState().routes.at(-1)).toMatchObject(destination);
    } finally {
      state.savedFolderKeys.clear();
      state.existingProjects = [];
    }
  });
});
