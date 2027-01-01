import { installTestComposer } from "../../testing/composerAccount";
import { RegistryContext } from "@effect/atom-react";
import {
  PaddockConnectionError,
  type ConnectionUpdate,
  type PaddockClient,
  type Session,
  type SessionSnapshot,
} from "@paddockai/client";
import { PaddockProvider } from "@paddockai/react";
import { paddockThreadShell } from "@t3tools/client-runtime/paddock-sessions";
import { presentThreadShell } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, type ComponentProps, type ReactNode, useImperativeHandle, useState } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../../state/atom-registry";
import {
  getComposerDraftSnapshot,
  setComposerDraftText,
  useComposerDraft,
  waitForComposerDraftsLoaded,
} from "../../state/use-composer-drafts";
import type { ThreadComposer } from "./ThreadComposer";
import type { ThreadDetailScreenProps } from "./ThreadDetailScreen";
import type { ThreadFeed } from "./ThreadFeed";
import { ThreadRouteScreen } from "./ThreadRouteScreen";
import { ThreadScreenBinding, ThreadScreenHost } from "./ThreadScreenHost";

const { stub } = vi.hoisted(() => {
  const Component = (props?: { readonly children?: ReactNode }) => props?.children ?? null;
  // Unlisted exports render their children, so the real thread screen mounts without native views.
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
  return { stub };
});

const fake = vi.hoisted(() => ({
  project: { environmentId: "agt_1", id: "project", title: "Project", workspaceRoot: "/repo" },
  create: vi.fn(),
  branch: null as string | null,
  account: "one",
  worktreePath: null as string | null,
  setup: vi.fn(),
  checkout: vi.fn(),
  send: vi.fn(),
  queue: vi.fn(),
  opening: vi.fn(),
  frames: [] as string[][],
  client: null as unknown as PaddockClient,
  setParams: (_params: object) => {},
  listed: null as ReturnType<typeof presentThreadShell> | null,
  detail: null as ThreadDetailScreenProps | null,
  composer: null as ComponentProps<typeof ThreadComposer> | null,
  feed: null as ComponentProps<typeof ThreadFeed> | null,
  control: null as Record<string, unknown> | null,
  blur: vi.fn(),
}));

vi.mock("react-native", () =>
  stub({
    AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
    Keyboard: { dismiss: () => {} },
    Platform: { OS: "ios" },
    Pressable: () => null,
    View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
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
vi.mock("@legendapp/list/keyboard", () => ({
  useKeyboardScrollToEnd: () => ({ freeze: { set: () => {} }, scrollMessageToEnd: async () => {} }),
}));
vi.mock("expo-haptics", () => ({ selectionAsync: async () => {} }));
vi.mock("@react-navigation/native", () => ({
  CommonActions: { setParams: (params: object) => params },
  useNavigation: () => ({ dispatch: (params: object) => fake.setParams(params) }),
  useRoute: () => ({ name: "Thread", key: "route" }),
  useIsFocused: () => true,
  useFocusEffect: () => {},
  usePreventRemove: () => {},
  usePreventRemoveContext: () => ({ preventedRoutes: {} }),
  createNavigationContainerRef: () => ({ current: null }),
}));
vi.mock("@react-navigation/elements", async () => ({
  HeaderHeightContext: (await import("react")).createContext<number | undefined>(undefined),
}));
vi.mock("react-native-keyboard-controller", () =>
  stub({
    KeyboardController: { isVisible: () => false, dismiss: async () => {} },
    useKeyboardState: (select: (state: { isVisible: boolean; height: number }) => unknown) =>
      select({ isVisible: false, height: 0 }),
    useReanimatedKeyboardAnimation: () => ({ height: { value: 0 }, progress: { value: 0 } }),
  }),
);
vi.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
  },
  File: class {
    exists = false;
    create() {}
    write() {}
    moveSync() {}
  },
  Paths: { document: { uri: "file:///documents" } },
}));
vi.mock("../../components/ui/ScreenContent", () => ({
  ScreenContent: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../components/LoadingScreen", () => ({ LoadingScreen: fake.opening }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/AppText", () => ({ AppText: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({ SymbolView: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn(), confirm: vi.fn() }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: () => null }));
vi.mock("../../components/AgentSessionListFailureNotice", () => ({
  AgentSessionListFailureNotice: () => null,
}));
vi.mock("../../components/EnvironmentMachineSymbol", () => ({
  EnvironmentMachineSymbol: () => null,
}));
vi.mock("../../components/ComposerEditor", () => ({ ComposerEditor: () => null }));
vi.mock("../../components/ComposerToolbar", () => ({ ComposerInlineControl: () => null }));
vi.mock("../../native/native-glass", () => ({ NATIVE_LIQUID_GLASS_SUPPORTED: false }));
vi.mock("../../native/NativeScrollViewMarker", () => ({
  NativeScrollEdgeEffectsContext: () => null,
}));
vi.mock("../../native/useOpenPullRequest", () => ({ useOpenPullRequest: () => () => {} }));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "uuid" }));
vi.mock("../../lib/modelOptions", () => ({
  resolveSelectableModelSelection: () => null,
  isModelSelectionUnavailable: () => false,
}));
vi.mock("../../padcodeApi", () => ({ toPadcodeApiError: (error: unknown) => error }));
vi.mock("../../state/agents", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const none = Atom.make(null);
  return {
    agentDirectoryAtom: Atom.make(AsyncResult.initial()),
    agentSandboxStatusAtom: () => none,
    agentEntryAtom: () => none,
    agentScopeAtom: () => Atom.make({ signal: new AbortController().signal, sessions: new Set() }),
    useAgentSessionServerConfig: () => null,
    refreshAgents: () => {},
  };
});
vi.mock("../../state/paddockSessions", async () => {
  const { Atom } = await import("effect/reactivity");
  const available = Atom.make("available");
  return { agentSessionTargetAtom: () => available };
});
vi.mock("../../state/paddockClient", () => ({
  readPaddockClient: () => fake.client,
  readPaddockAccount: () => ({ userId: fake.account }),
}));
vi.mock("../../state/agentFiles", () => ({ useAgentAccess: () => ({}) }));
vi.mock("../../state/github", async () => ({
  pullRequestStatusesAtom: (await import("effect/reactivity")).Atom.make(new Map()),
}));
vi.mock("../../state/threads", async () => {
  const none = (await import("effect/reactivity")).Atom.make(null);
  return { paddockThreadFacts: {}, environmentThreadDetails: { runStopAtom: () => none } };
});
vi.mock("../../state/readState", () => ({ useSessionReadState: () => null }));
vi.mock("../../state/paddockThread", async (original) => ({
  ...(await original<object>()),
  usePublishPaddockThreadFacts: () => {},
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({}) }));
vi.mock("../../state/preferences", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return { mobilePreferencesAtom: Atom.make(AsyncResult.initial()) };
});
vi.mock("../../state/followUpQueue", () => ({
  getFollowUpQueue: () => ({ messages: [], held: false }),
  useFollowUpQueue: () => ({ messages: [], held: false }),
  queueFollowUp: fake.queue,
}));
vi.mock("../../state/workspace", () => ({
  useWorkspaceState: () => ({ state: {} }),
  useWorkspaceEnvironments: () => [{ environmentId: "agt_1", connectionState: "connected" }],
}));
vi.mock("../../state/projects", () => ({
  useAgentProjects: () => [fake.project],
  projectEnvironment: {},
}));
vi.mock("../../state/projectClones", () => ({ useProjectClone: () => null }));
vi.mock("../../state/sourceControl", () => ({ sourceControlEnvironment: {} }));
vi.mock("../../state/entities", () => ({
  useEnvironmentServerConfig: () => null,
  useThreadReportedModelSelection: () => null,
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => () => {} }));
vi.mock("../../state/environmentCapabilities", () => ({ useEnvironmentCapability: () => false }));
vi.mock("../../state/use-composer-attachment-actions", () => ({
  useComposerAttachmentActions: () => ({}),
}));
vi.mock("../../state/paddockDraftAttachments", () => ({
  readDraftAttachmentInputs: async () => [],
}));
vi.mock("../../state/worktreeSetup", () => ({ prepareWorktreeSetup: () => fake.setup }));
vi.mock("../../state/composer-attachment-uploads", async () => ({
  composerAttachmentUploadsAtom: (await import("effect/reactivity")).Atom.make({}),
  composerAttachmentUploadBlockReason: () => null,
  composerAttachmentsStillUploading: () => false,
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteEnvironmentRuntime: () => null,
}));
vi.mock("../../state/use-selected-thread-git-actions", () => ({
  useSelectedThreadGitActions: () => ({}),
}));
vi.mock("../../state/use-selected-thread-git-state", () => ({
  useSelectedThreadGitState: () => ({}),
}));
vi.mock("../../state/use-selected-thread-requests", () => ({
  useSelectedThreadRequests: () => ({
    activePendingApproval: null,
    activePendingApprovals: [],
    activePendingUserInput: null,
  }),
}));
vi.mock("../../state/use-selected-thread-worktree", () => ({
  useSelectedThreadWorktree: () => ({ selectedThreadCwd: null }),
}));
vi.mock("../../state/use-terminal-session", () => ({
  useKnownTerminalSessions: () => ({ sessions: [] }),
}));
vi.mock("../../state/use-thread-selection", () => ({
  useThreadSelection: () => ({ selectedThread: fake.listed, selectedThreadProject: null }),
}));
vi.mock("../../state/use-vcs-action-state", () => ({ useGitActionProgress: () => null }));
vi.mock("../../state/vcs", async () => {
  const none = (await import("effect/reactivity")).Atom.make(null);
  const Effect = await import("effect/Effect");
  return {
    vcsEnvironment: {
      createSessionWorktree: {
        label: "test:create",
        run: () => Effect.sync(() => fake.checkout()),
      },
    },
    vcsStatusRevalidation: () => none,
  };
});
vi.mock("../sharing/IncomingShareProvider", async () => ({
  noHandedShareIdAtom: (await import("effect/reactivity")).Atom.make(null),
  useIncomingShare: () => ({}),
}));
vi.mock("../keyboard/hardwareKeyboardCommands", () => ({ useHardwareKeyboardCommand: () => {} }));
vi.mock("../connection/ConnectionStatusDot", () => ({ ConnectionStatusDot: () => null }));
vi.mock("../connection/connectionTone", () => ({ connectionTone: () => "neutral" }));
vi.mock("../files/thread-file-navigator-pane", () => ({ ThreadFileNavigatorPane: () => null }));
vi.mock("../layout/AdaptiveWorkspaceLayout", () => ({
  Inspector: () => null,
  useAdaptiveWorkspaceLayout: () => ({ layout: { variant: "compact" } }),
}));
vi.mock("../layout/workspace-inspector-sheet", () => ({ InspectorSheetContext: {} }));
vi.mock("../layout/workspace/useAndroidWorkspaceNavigation", () => ({
  useAndroidWorkspaceBack: () => {},
  useWorkspaceBackNavigation: () => () => {},
}));
vi.mock("./DraftEnvironmentControl", () => ({ DraftEnvironmentControl: () => null }));
vi.mock("./DraftThreadHeader", () => ({ DraftThreadHeader: () => null }));
vi.mock("./ProjectCloneBanner", () => ({ ProjectCloneBanner: () => null }));
vi.mock("./ThreadVisitWatermark", () => ({ ThreadVisitWatermark: () => null }));
vi.mock("./GitActionProgressOverlay", () => ({ GitActionProgressOverlay: () => null }));
vi.mock("./ThreadHeader", () => ({ ThreadHeader: () => null }));
vi.mock("./git/GitOverviewSheet", () => ({ GitOverviewSheet: () => null }));
vi.mock("./thread-inspector-header", () => ({ ThreadInspectorHeader: () => null }));
vi.mock("./thread-inspector-preview", () => ({ ThreadInspectorPreview: () => null }));
vi.mock("./useRememberThreadProject", () => ({ useRememberThreadProject: () => {} }));
vi.mock("./useThreadStatusAnnouncements", () => ({ useThreadStatusAnnouncements: () => {} }));
vi.mock("./useThreadWorkspace", () => ({ useMissingWorkspace: () => null }));
vi.mock("./new-task-flow-provider", () => ({
  useNewTaskFlow: () => {
    const [submitting, setSubmitting] = useState(false);
    const model = { instanceId: "claude-code", model: "claude-sonnet-5-5" };
    return {
      submitting,
      setSubmitting,
      draftKey: "draft",
      selectedProject: fake.project,
      projectScopes: [],
      environments: [],
      availableBranches: [],
      workspaceMode: "local",
      selectedModel: model,
      attachments: [],
      loadBranches: () => {},
      resolveWorkspaceSelection: () => ({ mode: "local" }),
      buildPendingTaskMessage: (metadata: object) => ({
        ...metadata,
        environmentId: fake.project.environmentId,
        creation:
          fake.branch === null
            ? null
            : {
                projectId: fake.project.id,
                workspaceMode: fake.worktreePath === null ? "worktree" : "local",
                branch: fake.branch,
                worktreePath: fake.worktreePath,
              },
        modelSelection: model,
        text: getComposerDraftSnapshot("draft").text,
        attachments: [],
      }),
    };
  },
}));
vi.mock("../../state/thread-composer-error", async () =>
  stub({
    threadComposerErrorsAtom: (await import("effect/reactivity")).Atom.make({}),
  }),
);
vi.mock("../../state/paddockThreadCommands", () => ({ paddockThreadCommands: {} }));
vi.mock("../../state/orchestration", async () => {
  const denied = (await import("effect/reactivity")).Atom.make(false);
  return { orchestrationEnvironment: { forceStopThread: { permissionAtom: () => denied } } };
});
vi.mock("../../state/session", () => ({ useEnvironmentScopeDenied: () => false }));
vi.mock("../../state/not-sent-thread-message", () => stub());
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
vi.mock("../../components/ui/useBarInset", () => ({ useBarOverlap: () => 0 }));
vi.mock("../layout/workspace-content-width", () =>
  stub({ useWorkspaceContentWidth: () => null, useWorkspaceSettledContentWidth: () => null }),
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
vi.mock("./ThreadAgentsSheet", () => ({ useThreadTurnSubagents: () => null }));
vi.mock("./ThreadCreationFailedCard", () => stub());
vi.mock("./ThreadGuestShareBar", () => stub());
vi.mock("./ThreadSideChatsRow", () => stub());
vi.mock("./ThreadWorkspaceSheet", () => stub());
vi.mock("./WorkspaceMutationIdProvider", () => stub());
vi.mock("./floating-working-control", () =>
  stub({
    FLOATING_WORKING_CONTROL_COVERAGE: 50,
    FloatingWorkingControl: (props: Record<string, unknown>) => {
      fake.control = props;
      return null;
    },
  }),
);
vi.mock("./threadStreamHaptics", async () => {
  const none = (await import("effect/reactivity")).Atom.make(null);
  return { threadStreamHaptics: () => none };
});
vi.mock("./useOpenLinkedThread", () => ({ useOpenLinkedThread: () => () => {} }));
vi.mock("./ThreadFeed", () => ({
  ThreadFeed: (props: ComponentProps<typeof ThreadFeed>) => {
    fake.feed = props;
    return (
      <section>
        {props.feed.map((row) =>
          row.type === "message" ? <p key={row.id}>{row.message.text}</p> : null,
        )}
      </section>
    );
  },
}));
vi.mock("./ThreadComposer", () => ({
  COMPOSER_COLLAPSED_CHROME: 60,
  ThreadComposer: (props: ComponentProps<typeof ThreadComposer>) => {
    fake.composer = props;
    const { text } = useComposerDraft(props.draftKey ?? null);
    useImperativeHandle(props.editorRef, () => ({
      focus: () => {},
      blur: fake.blur,
      setSelection: () => {},
      flushPendingInput: async () => {},
    }));
    return <input value={text} readOnly={props.interactionLocked === true} onChange={() => {}} />;
  },
}));
// The real screen, with the props the route hands it recorded on the way in.
vi.mock("./ThreadDetailScreen", async (original) => {
  const { ThreadDetailScreen } = await original<typeof import("./ThreadDetailScreen")>();
  return {
    ThreadDetailScreen: (props: ComponentProps<typeof ThreadDetailScreen>) => {
      fake.detail = props;
      if (!props.draftMode)
        fake.frames.push(
          props.selectedThreadFeed.flatMap((row) =>
            row.type === "message" ? [row.message.text] : [],
          ),
        );
      return <ThreadDetailScreen {...props} />;
    },
  };
});

const at = "2026-12-14T10:00:00.000Z";
const session = {
  id: "ses_first",
  agentId: "agt_1",
  externalId: null,
  harness: "claude-code",
  cwd: null,
  metadata: {},
  config: { model: "claude-sonnet-5-5", permissionMode: null, effort: null },
  createdAt: at,
  deleted: false,
  summary: {
    running: false,
    lastTurn: null,
    queued: 1,
    pendingQuestions: [],
    background: [],
    turns: 0,
    turnsDurationMs: 0,
    lastActivityAt: at,
  },
} as unknown as Session;

installTestComposer();

async function mountDraft(before: ReadonlyArray<ConnectionUpdate> = []) {
  fake.frames = [];
  fake.branch = null;
  fake.account = "one";
  fake.worktreePath = null;
  fake.setup.mockReset();
  fake.checkout.mockReset().mockImplementation(() => ({
    localBase: false,
    worktree: {
      path: `/home/user/workspace/task-${fake.checkout.mock.calls.length}`,
      refName: "topic",
    },
  }));
  fake.listed = null;
  fake.create.mockReset();
  fake.opening.mockReset();
  fake.blur.mockReset();
  fake.queue.mockReset();
  fake.send.mockReset();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await waitForComposerDraftsLoaded();
  setComposerDraftText("draft", "first");
  const snapshot = Promise.withResolvers<SessionSnapshot | null>();
  const created = Promise.withResolvers<unknown>();

  fake.send.mockResolvedValue({});
  fake.client = {
    agent: () => ({ sessions: { create: fake.create, list: async () => ({ data: [] }) } }),
    session: (sessionId: string) => ({
      send: (message: unknown) => fake.send(sessionId, message),
      watch: () => ({
        close: () => {},
        reconnect: () => {},
        async *[Symbol.asyncIterator]() {
          yield* before;
          const first = await snapshot.promise;
          if (first === null) {
            yield { kind: "end", reason: "deleted" };
            return;
          }
          yield { kind: "snapshot", session: first, cursor: "c" };
          yield { kind: "synced", cursor: "c" };
          await new Promise(() => {});
        },
      }),
    }),
  } as unknown as PaddockClient;
  const container = document.createElement("div");
  const root = createRoot(container);
  let params: object = { draft: { environmentId: "agt_1", projectId: "project" } };
  const show = () =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <PaddockProvider client={fake.client}>
          <ThreadRouteScreen route={{ name: "Thread", key: "route", params } as never} />
        </PaddockProvider>
      </RegistryContext.Provider>,
    );
  fake.setParams = (next) => {
    params = next;
    show();
  };
  const render = () => act(async () => show());
  await render();
  return {
    container,
    render,
    snapshot,
    created,
    send: () => fake.detail!.onSendMessage(),
    [Symbol.dispose]: () => act(() => root.unmount()),
  };
}

it("keeps the composer and first bubble through create, a faster list update, a follow-up and the first snapshot", async () => {
  using screen = await mountDraft();
  const { container, render, snapshot, created, send } = screen;
  fake.create.mockReturnValueOnce(created.promise);
  const editor = container.querySelector("input");
  expect(editor).not.toBeNull();
  await act(async () => {
    void send();
  });
  expect(fake.create).toHaveBeenCalledOnce();
  expect(getComposerDraftSnapshot("draft").text).toBe("first");
  const id = fake.create.mock.calls[0]![0].message.messageId;
  await act(async () => created.resolve({ session, created: true, messageId: id }));
  const check = () => {
    expect(fake.opening).not.toHaveBeenCalled();
    expect(container.querySelector("input")).toBe(editor);
    expect(
      Array.from(container.querySelectorAll("p"), (p) => p.textContent).filter(
        (text) => text === "first",
      ),
    ).toHaveLength(1);
  };
  check();
  expect(id).toMatch(/^msg_/);
  fake.listed = presentThreadShell(
    EnvironmentId.make(session.agentId),
    paddockThreadShell({ ...session, summary: { ...session.summary, running: true } }),
  );
  await render();
  check();
  await act(async () => fake.detail!.onChangeDraftMessage("second"));
  await act(async () => {
    void send();
  });
  expect(fake.create).toHaveBeenCalledOnce();
  expect(fake.send).toHaveBeenCalledExactlyOnceWith(session.id, {
    messageId: expect.stringMatching(/^msg_/),
    text: "second",
    metadata: { text: "second" },
  });
  expect(fake.detail!.queuedMessages).toHaveLength(0);
  expect(container.textContent).toContain("second");
  expect(fake.queue).not.toHaveBeenCalled();
  check();
  const startedAt = { occurredAt: at, recordedAt: at };
  const turnId = "trn_1";
  const input = (id: string, text: string) => ({
    id,
    threadId: "main",
    at: startedAt,
    actor: { kind: "user", id: "user", name: null },
    message: { id, kind: "user.text", text, replyTo: null, metadata: {} },
  });
  const running = { id: turnId, state: "running", startedAt, endedAt: null };
  await act(async () =>
    snapshot.resolve({
      ...session,
      summary: { ...session.summary, running: true, lastTurn: running, turns: 1 },
      threads: [{ id: "main", kind: "main", openTurnId: turnId, position: "09" }],
      turns: [
        {
          ...running,
          threadId: "main",
          generation: 1,
          index: 1,
          origin: "user",
          triggers: null,
          error: null,
          reason: null,
          stats: null,
          results: [],
          stoppedBy: null,
          harnessTurnId: null,
          position: "10",
          modelMessageStops: {},
          items: [{ ...input(id, "first"), turnId, state: "accepted", position: "11" }],
        },
      ],
      nextCursor: null,
      items: [],
      tasks: [],
      markers: [],
      cursor: "c",
      live: null,
      queue: [
        {
          ...input(fake.send.mock.calls[0]![1].messageId, "second"),
          turnId: null,
          position: null,
          state: "queued",
          queuedDuringTurn: turnId,
        },
      ],
    } as unknown as SessionSnapshot),
  );
  check();
  expect(fake.frames.every((frame) => frame.filter((text) => text === "first").length === 1)).toBe(
    true,
  );
  expect(fake.detail!.contentPresentation.kind).toBe("ready");
  expect(fake.detail!.queuedMessages).toMatchObject([{ text: "second", paddockDelivery: "steer" }]);
  expect(fake.detail!.activeThreadBusy).toBe(true);
  await act(async () => fake.detail!.onChangeDraftMessage("while running"));
  await act(async () => {
    void send();
  });
  expect(fake.send).toHaveBeenLastCalledWith(session.id, {
    messageId: expect.stringMatching(/^msg_/),
    text: "while running",
    metadata: { text: "while running" },
  });
  expect(fake.queue).not.toHaveBeenCalled();
  await act(async () => fake.detail!.onChangeDraftMessage("wait"));
  fake.queue.mockResolvedValueOnce("msg_wait");
  await act(async () => {
    await fake.detail!.onSendMessage("queue");
  });
  expect(fake.queue).toHaveBeenCalledExactlyOnceWith(session.id, "wait", [], { text: "wait" });
  expect(fake.send).toHaveBeenCalledTimes(2);
});

it("turns the draft into its session on one surface, with the message shown in every commit", async () => {
  using screen = await mountDraft();
  document.body.append(screen.container);
  using _attached = { [Symbol.dispose]: () => screen.container.remove() };
  fake.create.mockReturnValueOnce(screen.created.promise);
  const editor = screen.container.querySelector("input")!;
  const feed = screen.container.querySelector("section");
  expect(feed).not.toBeNull();
  expect(fake.feed!.isDraft).toBe(true);
  // What each commit shows: the message in the composer, in the feed, or nowhere.
  const shown: string[] = [];
  const record = () =>
    shown.push(
      screen.container.querySelector("p")?.textContent ??
        (screen.container.querySelector("input")?.value || "nothing"),
    );
  const observer = new MutationObserver(record);
  observer.observe(screen.container, { childList: true, subtree: true, attributes: true });
  using _observer = { [Symbol.dispose]: () => observer.disconnect() };
  let sent: Promise<unknown> = Promise.resolve();
  await act(async () => {
    sent = fake.composer!.onSendMessage();
  });
  expect(editor.readOnly).toBe(true);
  const blursWhenSent = fake.blur.mock.calls.length;
  // Tapped again while the session is being created.
  editor.focus();
  const messageId = fake.create.mock.calls[0]![0].message.messageId;
  // The navigator may show the session some frames after the send asked for it.
  const switchRoute = fake.setParams;
  let params: object = {};
  fake.setParams = (next) => {
    params = next;
  };
  await act(async () => screen.created.resolve({ session, created: true, messageId }));
  await act(async () => void (await sent));
  expect(editor.value).toBe("first");
  expect(editor.readOnly).toBe(true);
  await act(async () => switchRoute(params));

  expect(screen.container.querySelector("input")).toBe(editor);
  expect(document.activeElement).toBe(editor);
  // The keyboard closes as the message is sent, never under text typed since.
  expect(blursWhenSent).toBe(1);
  expect(fake.blur).toHaveBeenCalledTimes(1);
  expect(editor.readOnly).toBe(false);
  expect(editor.value).toBe("");
  expect(screen.container.querySelector("p")?.textContent).toBe("first");
  expect(screen.container.querySelector("section")).toBe(feed);
  expect(fake.feed!.isDraft).toBe(false);
  expect(new Set(shown)).toEqual(new Set(["first"]));
  expect(getComposerDraftSnapshot("draft").text).toBe("");

  await act(async () => fake.composer!.onChangeDraftMessage("typed early"));
  await act(async () =>
    screen.snapshot.resolve({
      ...session,
      threads: [{ id: "main", kind: "main", openTurnId: null, position: "09" }],
      turns: [],
      nextCursor: null,
      items: [],
      tasks: [],
      markers: [],
      cursor: "c",
      live: null,
      queue: [],
    } as unknown as SessionSnapshot),
  );
  expect(screen.container.querySelector("input")).toBe(editor);
  expect(editor.value).toBe("typed early");
});

it("starts a fresh surface when the host goes straight to another session", async () => {
  using _screen = await mountDraft();
  fake.create.mockImplementationOnce(async ({ message }) => ({
    session,
    created: true,
    messageId: message.messageId,
  }));
  await act(async () => void (await fake.composer!.onSendMessage()));
  const live = fake.detail!;
  const container = document.createElement("div");
  const root = createRoot(container);
  using _root = { [Symbol.dispose]: () => act(() => root.unmount()) };
  const show = (id: string) =>
    act(async () =>
      root.render(
        <RegistryContext.Provider value={appAtomRegistry}>
          <ThreadScreenHost>
            <ThreadScreenBinding
              {...live}
              contentPresentation={{ kind: "ready" }}
              selectedThread={{ ...live.selectedThread, id: ThreadId.make(id) }}
            />
          </ThreadScreenHost>
        </RegistryContext.Provider>,
      ),
    );
  await show("ses_a");
  const editor = container.querySelector("input");
  act(() => fake.feed!.onIsAtEndChange!(false));
  expect(fake.control!.showScrollToEnd).toBe(true);
  await show("ses_b");
  expect(container.querySelector("input")).not.toBe(editor);
  expect(fake.control!.showScrollToEnd).toBe(false);
});

it("keeps a failed draft and reuses its message id on retry, without replaying it if the watch fails", async () => {
  using screen = await mountDraft();
  fake.create.mockRejectedValueOnce(new Error("connection lost"));
  await act(async () => {
    expect(await screen.send()).toBeNull();
  });
  expect(getComposerDraftSnapshot("draft").text).toBe("first");
  expect(fake.detail!.draftMode).toBeDefined();
  const { externalId, message } = fake.create.mock.calls[0]![0];
  fake.create.mockResolvedValueOnce({ session, created: false, messageId: message.messageId });
  await act(async () => {
    await screen.send();
  });
  expect(fake.create.mock.calls[1]![0]).toMatchObject({ externalId, message });
  expect(getComposerDraftSnapshot("draft").text).toBe("");
  expect(screen.container.textContent).toContain("first");
  await act(async () => screen.snapshot.reject(new Error("watch failed")));
  expect(screen.container.querySelector("input")).toBeNull();
  expect(screen.container.textContent).not.toContain("first");
  expect(fake.create).toHaveBeenCalledTimes(2);
  expect(fake.send).not.toHaveBeenCalled();
});

it("keeps the first bubble while the watch's first connection is tried again", async () => {
  using screen = await mountDraft([
    {
      kind: "connection",
      state: "reconnecting",
      retryInMs: 500,
      error: new PaddockConnectionError("offline"),
    },
  ]);
  fake.create.mockImplementationOnce(async ({ message }) => ({
    session,
    created: true,
    messageId: message.messageId,
  }));
  await act(async () => {
    await screen.send();
  });
  expect(screen.container.textContent).toContain("first");
  expect(fake.opening).not.toHaveBeenCalled();
});

it.each(["thread", "account", "deletion"])(
  "drops the receipt on %s change before the first load",
  async (change) => {
    using screen = await mountDraft();
    fake.create.mockImplementationOnce(async ({ message }) => ({
      session,
      created: true,
      messageId: message.messageId,
    }));
    await act(async () => {
      await screen.send();
    });
    expect(screen.container.textContent).toContain("first");
    if (change === "deletion") {
      await act(async () => screen.snapshot.resolve(null));
      expect(screen.container.querySelector("input")).toBeNull();
      expect(fake.opening).not.toHaveBeenCalled();
      return;
    }
    if (change === "thread") {
      await act(async () =>
        fake.setParams({ environmentId: session.agentId, threadId: "ses_other" }),
      );
      await act(async () =>
        fake.setParams({ environmentId: session.agentId, threadId: session.id }),
      );
    } else {
      fake.client = { ...fake.client } as PaddockClient;
      await screen.render();
    }
    expect(screen.container.textContent).not.toContain("first");
    expect(fake.opening).toHaveBeenCalled();
  },
);

it.each(["same", "branch", "worktree", "account"])(
  "after an unconfirmed create, only the same target reuses the checkout and id (%s)",
  async (change) => {
    using screen = await mountDraft();
    fake.branch = "main";
    fake.create.mockRejectedValueOnce(new Error("timeout"));
    await act(async () => {
      expect(await screen.send()).toBeNull();
    });
    const [first] = fake.create.mock.calls[0]!;
    expect(fake.setup).toHaveBeenCalledOnce();
    if (change === "branch") fake.branch = "release";
    if (change === "worktree") fake.worktreePath = "/home/user/workspace/other";
    if (change === "account") fake.account = "two";
    fake.create.mockImplementationOnce(async (request) => ({
      session: {
        ...session,
        cwd: request.externalId === first.externalId ? first.cwd : request.cwd,
      },
      created: request.externalId !== first.externalId,
      messageId: request.message.messageId,
    }));
    await act(async () => {
      await screen.send();
    });
    const [retry] = fake.create.mock.calls[1]!;
    if (change === "same") {
      expect(fake.setup).toHaveBeenCalledOnce();
      expect(fake.checkout).toHaveBeenCalledOnce();
      expect(retry).toEqual(first);
    } else {
      expect(retry.externalId).not.toBe(first.externalId);
      expect(retry.message.messageId).not.toBe(first.message.messageId);
      expect(retry.cwd).not.toBe(first.cwd);
    }
  },
);
