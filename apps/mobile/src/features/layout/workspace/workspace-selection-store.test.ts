import * as NodeModule from "node:module";
import { expect, it, vi } from "vite-plus/test";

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
vi.mock("../../../persistence/imperative", () => ({
  loadPreferences: async () => ({
    workspaceSelections: {
      userId: "one",
      threads: { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID },
    },
  }),
  savePreferencesPatch: async () => undefined,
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
// The agent list and the chat's sessions have not been read yet, as on a cold start.
const agents = vi.hoisted(() => ({
  isReady: false,
  userId: "one" as string | null,
  unavailable: false,
}));
vi.mock("../../../state/padcodeAuthState", () => ({
  get padcodeUserIdAtom() {
    return agents.userId;
  },
}));
vi.mock("../../../state/agents", () => ({
  agentListAtom: agents,
  agentUnavailableAtom: () => agents.unavailable,
}));
vi.mock("../../../state/presentation", () => ({
  environmentPresentations: { presentationsAtom: new Map() },
}));
vi.mock("../../../state/atom-registry", () => ({
  appAtomRegistry: { get: (atom: unknown) => atom },
}));
const agentThreads = vi.hoisted(() => ({
  read: false,
  index: new Set<string>(),
}));
vi.mock("../../../state/paddockSessions", () => ({
  agentSessionsReadAtom: () => (agentThreads.read ? "read" : "unread"),
}));
vi.mock("../../../state/threads", () => ({
  environmentThreadShells: { environmentThreadIndexAtom: () => agentThreads.index },
  startOpeningEnvironmentThread: vi.fn(),
}));

import { startOpeningEnvironmentThread } from "../../../state/threads";
import { launchScreen, showsSignInWelcome } from "../../connection/launchScreen";
import { launchWorkspaceURL, workspaceSelectionCheck } from "./workspace-selection-store";

it("reopens a remembered chat whose id has reserved characters at that same chat", async () => {
  const url = await launchWorkspaceURL(Promise.resolve());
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
  vi.mocked(startOpeningEnvironmentThread).mockClear();
  const keychain = Promise.withResolvers<void>();
  const layout = Promise.withResolvers<void>();
  readLayout.mockImplementationOnce(() => {
    layout.resolve();
    return { usesSplitView: true };
  });
  const opening = launchWorkspaceURL(keychain.promise);
  try {
    await layout.promise;
    expect(startOpeningEnvironmentThread).not.toHaveBeenCalled();
    agents.isReady = true;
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
    expect(startOpeningEnvironmentThread).not.toHaveBeenCalled();
    expect(showsSignInWelcome(launchScreen({ status: "signedIn" }), routes)).toBe(false);
  } finally {
    agents.isReady = false;
  }
});

it("forgets a remembered chat only once its agent's sessions are read in full without it", () => {
  const selection = { environmentId: ENVIRONMENT_ID, threadId: MCP_THREAD_ID };
  agentThreads.read = false;
  agentThreads.index = new Set();
  expect(workspaceSelectionCheck.thread(selection)).toBe(true);
  agentThreads.read = true;
  expect(workspaceSelectionCheck.thread(selection)).toBe(false);
  agentThreads.index = new Set([MCP_THREAD_ID]);
  expect(workspaceSelectionCheck.thread(selection)).toBe(true);
  agentThreads.read = false;
});

it("does not restore another user's workspace, even if the new user can access the same server", async () => {
  try {
    agents.userId = "two";
    expect(await launchWorkspaceURL(Promise.resolve())).toBeNull();
    agents.userId = null;
    expect(await launchWorkspaceURL(Promise.resolve())).toBeNull();
    agents.userId = "one";
    agents.isReady = true;
    agents.unavailable = true;
    expect(await launchWorkspaceURL(Promise.resolve())).toContain(
      MCP_THREAD_ID.replace(":", "%3A"),
    );
  } finally {
    agents.userId = "one";
    agents.isReady = false;
    agents.unavailable = false;
  }
});
