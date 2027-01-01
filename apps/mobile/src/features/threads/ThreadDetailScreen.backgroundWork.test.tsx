import type { OrchestrationV2PendingBackgroundTask } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { harness, stub } = vi.hoisted(() => {
  const Component = (props?: { readonly children?: ReactNode }) => props?.children ?? null;
  // Unlisted exports render their children, so the screen mounts without the native tree.
  const stub = (exports: Record<string, unknown> = {}) =>
    new Proxy(exports, {
      has: () => true,
      get: (target, key) =>
        key in target
          ? target[key as string]
          : typeof key === "symbol" || key === "then"
            ? undefined
            : Component,
    });
  return {
    stub,
    harness: {
      control: null as null | Record<string, unknown>,
      feed: null as null | Record<string, unknown>,
      navigate: vi.fn(),
    },
  };
});

vi.mock("react-native", () =>
  stub({
    AppState: { addEventListener: () => ({ remove: () => {} }) },
    Keyboard: { dismiss: () => {} },
    Platform: { OS: "ios" },
    useWindowDimensions: () => ({ width: 400, height: 800 }),
  }),
);
vi.mock("react-native-reanimated", () => {
  const animation = { duration: () => animation };
  const shared = (value: unknown) => ({ value, get: () => value, set: () => {} });
  return stub({
    default: stub(),
    Easing: { out: () => () => 0, cubic: () => 0 },
    FadeInDown: animation,
    FadeOut: animation,
    ReduceMotion: { System: "system" },
    useAnimatedReaction: () => {},
    useAnimatedStyle: () => ({}),
    useDerivedValue: () => shared(0),
    useReducedMotion: () => true,
    useSharedValue: shared,
    withTiming: (value: unknown) => value,
  });
});
vi.mock("react-native-keyboard-controller", () =>
  stub({
    KeyboardController: { isVisible: () => false, dismiss: async () => {} },
    useKeyboardState: (select: (state: { isVisible: boolean; height: number }) => unknown) =>
      select({ isVisible: false, height: 0 }),
    useReanimatedKeyboardAnimation: () => ({ height: { value: 0 }, progress: { value: 0 } }),
  }),
);
vi.mock("@legendapp/list/keyboard", () => ({
  useKeyboardScrollToEnd: () => ({ freeze: { set: () => {} }, scrollMessageToEnd: async () => {} }),
}));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => {} }));
vi.mock("@react-navigation/native", () => ({
  useFocusEffect: () => {},
  useIsFocused: () => true,
  useNavigation: () => ({ navigate: harness.navigate }),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomMount: () => {},
  useAtomValue: (atom: { readonly value?: unknown }) => atom.value ?? null,
}));
vi.mock("@t3tools/client-runtime/voice-input", () => ({ voiceInputBlocksSubmission: () => false }));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: { value: { _tag: "Initial" } },
}));
vi.mock("../../state/entities", () => ({ useThreadReportedModelSelection: () => null }));
vi.mock("../../state/thread-composer-error", () =>
  stub({ threadComposerErrorsAtom: { value: {} } }),
);
vi.mock("../../state/threads", () => ({
  environmentThreadDetails: { runStopAtom: () => ({ value: null }) },
}));
vi.mock("../../state/paddockThreadCommands", () => ({ paddockThreadCommands: {} }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => async () => null }));
vi.mock("../../state/orchestration", () => ({
  orchestrationEnvironment: { forceStopThread: { permissionAtom: () => ({ value: false }) } },
}));
vi.mock("../../state/session", () => ({ useEnvironmentScopeDenied: () => false }));
vi.mock("../../state/readState", () => ({ markSessionVisited: () => {} }));
vi.mock("../../state/followUpQueue", () => stub());
vi.mock("../../state/not-sent-thread-message", () => stub());
vi.mock("../../state/use-composer-drafts", () => stub());
vi.mock("../../lib/appState", () => ({ useAppActive: () => true }));
vi.mock("../../lib/composerContext", () => stub());
vi.mock("../../lib/layout", () => ({
  ANDROID_READING_MAX_WIDTH: 720,
  CHAT_CONTENT_MAX_WIDTH: 720,
}));
vi.mock("../../lib/threadActivity", () => ({ threadFeedEntryMatchesSource: () => false }));
vi.mock("../../native/NativeLayoutObserver", () => stub());
vi.mock("../../native/NativeWorkspaceColumns", () => ({
  useNativeWorkspaceColumnsSupported: () => false,
}));
vi.mock("../../native/native-layout-metrics", () => ({
  useDeviceType: () => "phone",
  useNativeColumnLayoutMetrics: () => null,
}));
vi.mock("../../components/ComposerSurface", () => ({ useComposerBottomInset: () => 0 }));
vi.mock("../../components/RenderErrorBoundary", () => stub());
vi.mock("../../components/ui/Dialog", () => stub());
vi.mock("../../components/ui/useBarInset", () => ({ useBarOverlap: () => 0 }));
vi.mock("../layout/workspace-content-width", () =>
  stub({
    useWorkspaceContentWidth: () => null,
    useWorkspaceSettledContentWidth: () => null,
  }),
);
vi.mock("../layout/workspace/WorkspaceTabsContext", () => ({ useWorkspaceTabs: () => null }));
vi.mock("../layout/workspace/useSystemWorkspaceTabBar", () => ({
  useSidebarWorkspaceTabs: () => "none",
}));
vi.mock("../settings/appearance/AppearancePreferencesProvider", () => ({
  useAppearancePreferences: () => ({ themeAppearance: "light" }),
}));
vi.mock("../voice-input/VoiceInputProvider", () => ({
  useGlobalVoiceInput: () => ({ session: { ownerKey: null, controller: {} } }),
}));
vi.mock("./ChildThreadApprovals", () => stub());
vi.mock("./ComposerErrorNotice", () => stub());
vi.mock("./ComposerFeedback", () => stub());
vi.mock("./ComposerPopoverHost", () => stub());
vi.mock("./ComposerQueuedEdit", () => stub());
vi.mock("./ComposerUsageLimits", () => stub());
vi.mock("./FreshSessionNotice", () => stub());
vi.mock("./ManagedRuntimeModeNotice", () => stub());
vi.mock("./PendingApprovalCard", () => stub());
vi.mock("./PendingUserInputCard", () => stub());
vi.mock("./ProviderSubagentBar", () => stub());
vi.mock("./ThreadComposer", () => stub({ COMPOSER_COLLAPSED_CHROME: 60 }));
vi.mock("./ThreadCreationFailedCard", () => stub());
vi.mock("./ThreadGuestShareBar", () => stub());
vi.mock("./ThreadSideChatsRow", () => stub());
vi.mock("./ThreadWorkspaceSheet", () => stub());
vi.mock("./WorkspaceMutationIdProvider", () => stub());
vi.mock("./thread-feed-scroll-position", () => stub());
vi.mock("./threadStreamHaptics", () => ({ threadStreamHaptics: () => ({}) }));
vi.mock("./useOpenLinkedThread", () => ({ useOpenLinkedThread: () => () => {} }));
vi.mock("./ThreadAgentsSheet", () => ({ useThreadTurnSubagents: () => null }));
vi.mock("./ThreadFeed", () => ({
  ThreadFeed: (props: Record<string, unknown>) => {
    harness.feed = props;
    return null;
  },
}));
vi.mock("./floating-working-control", () => ({
  FLOATING_WORKING_CONTROL_COVERAGE: 50,
  FloatingWorkingControl: (props: Record<string, unknown>) => {
    harness.control = props;
    return null;
  },
}));

import { ThreadDetailScreen, type ThreadDetailScreenProps } from "./ThreadDetailScreen";

let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.control = null;
  harness.feed = null;
  harness.navigate.mockClear();
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
});

/** A thread whose turn has ended, with only background tasks still running. */
function renderEndedTurn(
  pendingBackgroundTasks: ReadonlyArray<OrchestrationV2PendingBackgroundTask>,
) {
  const props = {
    environmentId: "agt_1",
    selectedThread: {
      id: "ses_1",
      environmentId: "agt_1",
      title: "Thread",
      source: { lineage: { relationshipToParent: null }, creationSource: "user" },
      goal: null,
      latestRun: { runId: "run_1", completedAt: "2026-12-14T10:05:00.000Z" },
      latestUserMessageAt: null,
      lastVisitedAt: null,
      snoozedUntil: null,
      settledOverride: null,
      runtimeMode: "full-access",
      modelSelection: { instanceId: "claude", model: "claude-sonnet" },
      pendingBackgroundTasks,
    },
    selectedThreadDetailRef: { environmentId: "agt_1", threadId: "ses_1" },
    childThreadInputs: [],
    contentPresentation: { kind: "ready" },
    canOperateThread: true,
    connectionError: null,
    connectionStateLabel: "connected",
    environmentLabel: "Agent",
    feedbackSubmissions: [],
    selectedThreadFeed: [],
    activityRun: null,
    activeWorkStartedAt: null,
    isCompacting: false,
    creationState: null,
    activePendingApproval: null,
    activePendingApprovals: [],
    respondingApprovalId: null,
    activePendingUserInput: null,
    activePendingUserInputDrafts: {},
    activePendingUserInputAnswers: null,
    respondingUserInputId: null,
    activeThreadBusy: false,
    canStopThread: false,
    queuedRunEdit: null,
    composerDraftKey: null,
    canSteerActiveTurn: false,
    isSavingQueuedEdit: false,
    projectWorkspaceRoot: null,
    threadCwd: null,
    selectedThreadQueuedCount: 0,
    selectedThreadSentCount: 0,
    queuedMessages: [],
    dispatchingMessageId: null,
    serverConfig: null,
    offersSideChat: false,
    onResumeQueue: null,
  } as unknown as ThreadDetailScreenProps;
  act(() => root.render(<ThreadDetailScreen {...props} surfaceKey="agt_1:ses_1" />));
}

it("keeps the capsule while only background commands run after the turn, and opens them on the Commands tab", () => {
  renderEndedTurn([
    { taskId: "task_dev", kind: "command", description: "npm run dev", command: "npm run dev" },
    { taskId: "task_logs", kind: "monitor", description: "watch logs" },
  ]);
  expect(harness.control).toMatchObject({ status: null, agents: null, commandsCount: 2 });
  expect(harness.feed?.contentBottomInset).toBe(60 + 50);
  act(() => (harness.control!.onOpenCommands as () => void)());
  expect(harness.navigate).toHaveBeenCalledWith("ThreadAgents", {
    environmentId: "agt_1",
    threadId: "ses_1",
    tab: "commands",
  });
});

it("leaves background subagents to the agents segment", () => {
  renderEndedTurn([{ taskId: "agent_bg", kind: "subagent", description: "BG sleeper" }]);
  expect(harness.control).toMatchObject({ commandsCount: 0 });
});

it("shows no background status line above the composer", () => {
  renderEndedTurn([
    { taskId: "task_dev", kind: "command", description: "npm run dev", command: "npm run dev" },
    { taskId: "agent_bg", kind: "subagent", description: "BG sleeper" },
  ]);
  expect(harness.feed?.statusLines).toEqual([]);
});
