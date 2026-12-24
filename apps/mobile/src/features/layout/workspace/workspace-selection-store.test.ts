import * as NodeModule from "node:module";
import type { NavigationState } from "@react-navigation/native";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const requireFromNative = NodeModule.createRequire(
  NodeModule.createRequire(import.meta.url).resolve("@react-navigation/native/package.json"),
);
const { getStateFromPath } = requireFromNative("@react-navigation/core") as {
  readonly getStateFromPath: typeof import("@react-navigation/native").getStateFromPath;
};

const ENVIRONMENT_ID = "environment-1";
const MCP_THREAD_ID = "mcp:7b5c0f3e-2a41-4c8e-9d6b-1f2e3a4b5c6d";

vi.mock("react-native", () => ({
  AppState: { addEventListener: vi.fn() },
  Dimensions: { get: () => ({ width: 1180, height: 820 }) },
  Platform: { OS: "ios" },
}));
// The real createURL, configured as a development build with the dev scheme.
const expoLinking = await vi.hoisted(async () => {
  const { createRequire } = await import("node:module");
  const packageJson = createRequire(import.meta.url).resolve("expo-linking/package.json");
  return {
    createURL: packageJson.replace(/package\.json$/, "build/createURL.js"),
    modulesCore: createRequire(packageJson).resolve("expo-modules-core"),
  };
});
vi.mock(expoLinking.modulesCore, () => ({
  Platform: { select: (options: { readonly ios?: unknown }) => options.ios },
}));
vi.mock("expo-constants", () => ({
  default: { executionEnvironment: "bare", expoConfig: { scheme: "padcode-dev" } },
  ExecutionEnvironment: { Bare: "bare", Standalone: "standalone", StoreClient: "storeClient" },
}));
vi.mock("expo/internal/bundle-origin", () => ({ getBundleOrigin: () => null }));
vi.mock("expo-linking", () => import(expoLinking.createURL));
const savePreferencesPatch = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../../persistence/imperative", () => ({
  loadPreferences: async () => ({
    workspaceSelections: {
      userId: "one",
      threads: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID },
      pullRequests: { environmentId: "other", projectId: "p", repository: "o/r", number: 3 },
      settings: "SettingsAppearance",
    },
  }),
  savePreferencesPatch,
}));
vi.mock("../../../native/native-layout-metrics", () => ({
  currentNativeLayoutMetrics: () => null,
  firstNativeLayoutMetrics: async () => null,
}));
vi.mock("../../../native/NativeWorkspaceColumns", () => ({
  NATIVE_METRICS_TIMEOUT_MS: 0,
  nativeWorkspaceColumnsSupportedFor: () => true,
}));
const readLayout = vi.hoisted(() => vi.fn(() => ({ usesSplitView: true })));
vi.mock("../../../lib/layout", () => ({ deriveLayout: readLayout }));
const agents = await vi.hoisted(async () => {
  const { Atom, AtomRegistry, AsyncResult } = await import("effect/reactivity");
  const directory = Atom.make<AsyncResult.AsyncResult<Set<string>, Error>>(AsyncResult.initial());
  return {
    registry: AtomRegistry.make(),
    directory,
    list: Atom.make((get) => {
      const result = get(directory);
      return {
        isReady: AsyncResult.isSuccess(result),
        entries: AsyncResult.getOrElse(result, () => new Set<string>()),
      };
    }),
    user: Atom.make<string | null>("one"),
    unavailable: Atom.make(false),
    read: Atom.make("unread"),
    index: Atom.make(new Set<string>()),
    open: vi.fn(),
  };
});
vi.mock("../../../state/padcodeAuthState", () => ({ padcodeUserIdAtom: agents.user }));
vi.mock("../../../state/agents", () => ({
  agentDirectoryAtom: agents.directory,
  agentListAtom: agents.list,
  agentUnavailableAtom: () => agents.unavailable,
}));
vi.mock("../../../state/presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentPresentations: { presentationsAtom: Atom.make((get) => get(agents.list).entries) },
  };
});
vi.mock("../../../state/atom-registry", () => ({ appAtomRegistry: agents.registry }));
vi.mock("../../../state/paddockSessions", () => ({ agentSessionsReadAtom: () => agents.read }));
vi.mock("../../../state/threads", () => ({
  environmentThreadShells: { environmentThreadIndexAtom: () => agents.index },
  startOpeningEnvironmentThread: agents.open,
}));
const nav = vi.hoisted(() => ({
  state: { index: 0, routes: [{ name: "Home" }] },
  ready: () => {},
  changed: () => {},
  dispatch: vi.fn(),
}));
vi.mock("../../../lib/rootNavigation", () => ({
  rootNavigationRef: {
    current: {
      getRootState: () => nav.state,
      dispatch: nav.dispatch,
      addListener: (_event: string, listener: () => void) => {
        nav.changed = listener;
        return () => {
          nav.changed = () => {};
        };
      },
    },
  },
  whenRootNavigationReady: (run: () => void) => {
    nav.ready = run;
  },
}));

import { launchScreen, showsSignInWelcome } from "../../connection/launchScreen";

let store: typeof import("./workspace-selection-store");
function list(...ids: string[]) {
  agents.registry.set(agents.directory, AsyncResult.success(new Set(ids)));
}
beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  nav.state = { index: 0, routes: [{ name: "Home" }] };
  nav.ready = () => {};
  agents.registry.set(agents.user, "one");
  agents.registry.set(agents.unavailable, false);
  agents.registry.set(agents.read, "unread");
  list(ENVIRONMENT_ID);
  store = await import("./workspace-selection-store");
});

async function launchPending() {
  agents.registry.set(agents.directory, AsyncResult.initial(true));
  expect(await store.launchWorkspaceURL(Promise.resolve())).toBeNull();
  store.recordWorkspaceSelections(nav.state as NavigationState);
  nav.ready();
  expect(agents.open).not.toHaveBeenCalled();
  expect(savePreferencesPatch).not.toHaveBeenCalled();
}

it.each([{ ids: [] }, { ids: ["other"] }])(
  "drops only the removed server's remembered chat on a late listing $ids",
  async ({ ids }) => {
    await launchPending();
    list(...ids);
    expect(agents.open).not.toHaveBeenCalled();
    expect(nav.dispatch).not.toHaveBeenCalled();
    expect(store.currentWorkspaceSelections().threads).toBeUndefined();
    expect(savePreferencesPatch).toHaveBeenCalledExactlyOnceWith({
      workspaceSelections: {
        userId: "one",
        pullRequests: { environmentId: "other", projectId: "p", repository: "o/r", number: 3 },
        settings: "SettingsAppearance",
      },
    });
  },
);

it("does not discard the chat based on an empty listing being refreshed", async () => {
  agents.registry.set(agents.directory, AsyncResult.success(new Set<string>(), { waiting: true }));
  expect(await store.launchWorkspaceURL(Promise.resolve())).toBeNull();
  expect(savePreferencesPatch).not.toHaveBeenCalled();
  nav.ready();
  list(ENVIRONMENT_ID);
  expect(agents.open).toHaveBeenCalledExactlyOnceWith(ENVIRONMENT_ID, MCP_THREAD_ID);
});

it("restores a valid chat once, after Home is ready and the directory recovers", async () => {
  await launchPending();
  agents.registry.set(agents.directory, AsyncResult.fail(new Error("offline")));
  expect(savePreferencesPatch).not.toHaveBeenCalled();
  list("other", ENVIRONMENT_ID);
  list(ENVIRONMENT_ID);
  expect(agents.open).toHaveBeenCalledExactlyOnceWith(ENVIRONMENT_ID, MCP_THREAD_ID);
  expect(nav.dispatch).toHaveBeenCalledExactlyOnceWith({
    type: "SELECT_WORKSPACE_DETAIL",
    payload: {
      detail: {
        name: "Thread",
        params: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID },
      },
    },
  });
});

it.each(["navigation", "sign-out", "switch user", "compact"])(
  "does not reopen after %s while the directory loads",
  async (change) => {
    await launchPending();
    if (change === "navigation") {
      const home = nav.state;
      nav.state = { index: 1, routes: [{ name: "Home" }, { name: "Settings" }] };
      nav.changed();
      nav.state = home;
    }
    if (change === "sign-out") {
      agents.registry.set(agents.user, null);
      agents.registry.set(agents.user, "one");
    }
    if (change === "switch user") agents.registry.set(agents.user, "two");
    if (change === "compact") readLayout.mockReturnValueOnce({ usesSplitView: false });
    list(ENVIRONMENT_ID);
    expect(agents.open).not.toHaveBeenCalled();
    expect(nav.dispatch).not.toHaveBeenCalled();
    expect(savePreferencesPatch).not.toHaveBeenCalled();
  },
);

it("reopens a remembered chat whose id has reserved characters at that same chat", async () => {
  const url = await store.launchWorkspaceURL(Promise.resolve());
  expect(url).not.toBeNull();

  const state = getStateFromPath(url!.replace(/^padcode-dev:\/\//, ""), {
    screens: { Thread: "threads/:environmentId/:threadId" },
  });

  expect(state?.routes.at(-1)).toMatchObject({
    name: "Thread",
    params: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID },
  });
});

it("shows sign-in when a split-view cold launch remembers a thread before the keychain answers", async () => {
  const keychain = Promise.withResolvers<void>();
  const layout = Promise.withResolvers<void>();
  readLayout.mockImplementationOnce(() => {
    layout.resolve();
    return { usesSplitView: true };
  });
  const opening = store.launchWorkspaceURL(keychain.promise);
  await layout.promise;
  expect(agents.open).not.toHaveBeenCalled();
  agents.registry.set(agents.user, null);
  keychain.resolve();
  const url = await opening;
  const state = url
    ? getStateFromPath(url.replace(/^padcode-dev:\/\//, ""), {
        initialRouteName: "Home",
        screens: { Home: "", Thread: "threads/:environmentId/:threadId" },
      })
    : null;
  const routes = state?.routes.map((route) => route.name) ?? ["Home"];
  expect(showsSignInWelcome(launchScreen({ status: "signedOut" }), routes)).toBe(true);
  expect(url).toBeNull();
  expect(agents.open).not.toHaveBeenCalled();
  expect(showsSignInWelcome(launchScreen({ status: "signedIn" }), routes)).toBe(false);
});

it("forgets a remembered chat only once its agent's sessions are read in full without it", () => {
  const selection = { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID };
  expect(store.workspaceSelectionCheck.thread(selection)).toBe(true);
  agents.registry.set(agents.read, "read");
  expect(store.workspaceSelectionCheck.thread(selection)).toBe(false);
  agents.registry.set(agents.index, new Set([MCP_THREAD_ID]));
  expect(store.workspaceSelectionCheck.thread(selection)).toBe(true);
});

it("does not restore another user's workspace, even if the new user can access the same server", async () => {
  agents.registry.set(agents.user, "two");
  expect(await store.launchWorkspaceURL(Promise.resolve())).toBeNull();
  agents.registry.set(agents.user, null);
  expect(await store.launchWorkspaceURL(Promise.resolve())).toBeNull();
  agents.registry.set(agents.user, "one");
  list();
  agents.registry.set(agents.unavailable, true);
  expect(await store.launchWorkspaceURL(Promise.resolve())).toContain(
    MCP_THREAD_ID.replace(":", "%3A"),
  );
  expect(savePreferencesPatch).not.toHaveBeenCalled();
});
