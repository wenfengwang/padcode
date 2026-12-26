import { PaddockError, type Session, type Thread } from "@paddockai/client";
import { isProviderNativeSubagentThread } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  scopes: [] as string[],
  session: null as unknown,
  sessionError: null as unknown,
  thread: undefined as unknown,
  threadError: null as unknown,
  timelineThreadIds: [] as Array<string | undefined>,
  publishedThreadIds: [] as string[],
  timelineThreads: new Map<string, unknown>(),
  timelineTasks: [] as unknown[],
  stop: vi.fn(async (_target?: unknown) => {}),
  stopSessions: [] as string[],
  alerts: [] as string[],
  canOperateThreads: true,
  requestThreadIds: [] as string[],
  binding: null as null | Record<string, unknown>,
  dispatch: vi.fn(),
  watermarks: 0,
  unavailable: 0,
  readStates: new Map<string, unknown>(),
}));

vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
  Platform: { OS: "ios" },
  Pressable: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  View: ({ children }: { children: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@paddockai/react", () => ({
  SessionScope: ({ sessionId, children }: { sessionId: string; children: ReactNode }) => {
    harness.scopes.push(sessionId);
    return children;
  },
  useSession: () => ({
    session: harness.session,
    connection: "live",
    error: harness.sessionError,
    reconnect: () => {},
  }),
  usePaddock: () => ({
    session: (sessionId: string) => {
      harness.stopSessions.push(sessionId);
      return { stop: harness.stop };
    },
  }),
  useLive: () => null,
  useThread: () => ({
    thread: harness.thread,
    canStop: true,
    entries: [],
    error: harness.threadError,
  }),
  useTurn: () => ({ turn: undefined, entries: [] }),
  useTasks: () => [],
}));
vi.mock("@effect/atom-react", async () => {
  const { AsyncResult } = await import("effect/reactivity");
  return { useAtomValue: () => AsyncResult.initial(), useAtomMount: () => {} };
});
vi.mock("@react-navigation/native", () => ({
  StackActions: { replace: (name: string, params: unknown) => ({ name, params }) },
  useIsFocused: () => true,
  useNavigation: () => ({ navigate: () => {}, dispatch: harness.dispatch, setParams: () => {} }),
  useRoute: () => ({ name: "Thread" }),
}));
vi.mock("@react-navigation/elements", async () => ({
  HeaderHeightContext: (await import("react")).createContext<number | undefined>(undefined),
}));
vi.mock("./ThreadScreenHost", () => ({
  useThreadSubmission: () => ({ read: () => null }),
  ThreadScreenHost: ({ children }: { children: ReactNode }) => children,
  ThreadScreenFallback: ({ children }: { children: ReactNode }) => children,
  ThreadScreenBinding: (props: Record<string, unknown>) => {
    harness.binding = props;
    return null;
  },
}));
vi.mock("../../state/paddockThread", () => ({
  usePaddockThreadTimeline: (threadId?: string) => {
    harness.timelineThreadIds.push(threadId);
    return {
      visibleTurnItems: [],
      threads: harness.timelineThreads,
      tasks: harness.timelineTasks,
      queue: [],
      sources: null,
      loading: false,
      hasMore: false,
      loadingMore: false,
      error: null,
      loadMore: async () => {},
    };
  },
  usePublishPaddockThreadFacts: (
    _timeline: unknown,
    inputs: { readonly thread?: { id: string } },
  ) => {
    harness.publishedThreadIds.push(inputs.thread?.id ?? "main");
  },
}));
vi.mock("../../state/paddockSessions", async () => {
  const { Atom } = await import("effect/reactivity");
  const available = Atom.make("available");
  return { agentSessionTargetAtom: () => available };
});
vi.mock("../../state/agents", async () => {
  const { Atom } = await import("effect/reactivity");
  const none = Atom.make(null);
  return { agentEntryAtom: () => none, useAgentSessionServerConfig: () => null };
});
vi.mock("../../state/readState", () => ({
  useSessionReadState: (sessionId: string | null) =>
    sessionId === null ? null : (harness.readStates.get(sessionId) ?? null),
}));
vi.mock("./ThreadVisitWatermark", () => ({
  ThreadVisitWatermark: () => {
    harness.watermarks += 1;
    return null;
  },
}));
vi.mock("../../lib/uuid", () => ({ uuidv4: () => "uuid" }));
vi.mock("../../components/LoadingScreen", () => ({ LoadingScreen: () => null }));
vi.mock("../../components/ui/AppActivityIndicator", () => ({ AppActivityIndicator: () => null }));
vi.mock("../../components/ui/AppBar", () => ({ AppBar: () => null }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children: ReactNode }) => {
    if (children === "Thread not found" || children === "Session not found")
      harness.unavailable += 1;
    return <span>{children}</span>;
  },
}));
vi.mock("../../components/ui/Dialog", () => ({
  alert: (title: string) => harness.alerts.push(title),
  confirm: vi.fn(),
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../../native/native-glass", () => ({ NATIVE_LIQUID_GLASS_SUPPORTED: false }));
vi.mock("../../native/useOpenPullRequest", () => ({ useOpenPullRequest: () => () => {} }));
vi.mock("../../state/agentFiles", () => ({
  readAgentAccess: () => ({}),
  useAgentAccess: () => ({ canOperateThreads: harness.canOperateThreads }),
}));
vi.mock("../../state/query", () => ({ useEnvironmentQuery: () => ({}) }));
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
  useSelectedThreadRequests: (threadId: string) => {
    harness.requestThreadIds.push(threadId);
    return { activePendingUserInput: { requestId: `question-of-${threadId}` } };
  },
}));
vi.mock("../../state/use-selected-thread-worktree", () => ({
  useSelectedThreadWorktree: () => ({ selectedThreadCwd: null }),
}));
vi.mock("../../state/use-terminal-session", () => ({
  useKnownTerminalSessions: () => ({ sessions: [] }),
}));
vi.mock("../../state/use-thread-composer-state", () => ({ useThreadComposerState: () => ({}) }));
vi.mock("../../state/use-thread-selection", () => ({
  useThreadSelection: () => ({ selectedThread: null, selectedThreadProject: null }),
}));
vi.mock("../../state/use-vcs-action-state", () => ({
  dismissGitActionResult: () => {},
  useGitActionProgress: () => null,
}));
vi.mock("../../state/vcs", () => ({ vcsEnvironment: {}, vcsStatusRevalidation: () => null }));
vi.mock("../connection/connectionTone", () => ({ connectionTone: () => "neutral" }));
vi.mock("../files/thread-file-navigator-pane", () => ({ ThreadFileNavigatorPane: () => null }));
vi.mock("../layout/AdaptiveWorkspaceLayout", () => ({
  Inspector: () => null,
  useAdaptiveWorkspaceLayout: () => ({
    layout: { variant: "compact" },
    showInspector: () => {},
    toggleAuxiliaryPane: () => {},
  }),
  useWorkspacePaneState: () => ({ panes: {} }),
}));
vi.mock("../layout/workspace-inspector-sheet", () => ({ InspectorSheetContext: {} }));
vi.mock("../layout/workspace/useAndroidWorkspaceNavigation", () => ({
  useAndroidWorkspaceBack: () => {},
  useWorkspaceBackNavigation: () => () => {},
}));
vi.mock("./GitActionProgressOverlay", () => ({ GitActionProgressOverlay: () => null }));
vi.mock("./NewTaskDraftRouteScreen", () => ({ NewTaskDraftRouteScreen: () => null }));
vi.mock("./ThreadHeader", () => ({ ThreadHeader: () => null }));
vi.mock("./git/GitOverviewSheet", () => ({ GitOverviewSheet: () => null }));
vi.mock("./thread-inspector-header", () => ({ ThreadInspectorHeader: () => null }));
vi.mock("./thread-inspector-preview", () => ({
  InspectorContentScope: ({ children }: { children: ReactNode }) => children,
  ThreadInspectorPreview: () => null,
}));
vi.mock("./useRememberThreadProject", () => ({ useRememberThreadProject: () => {} }));
vi.mock("./useThreadStatusAnnouncements", () => ({ useThreadStatusAnnouncements: () => {} }));
vi.mock("./useThreadWorkspace", () => ({ useMissingWorkspace: () => null }));

import { ThreadRouteScreen } from "./ThreadRouteScreen";

const stamp = (iso: string) => ({ occurredAt: iso, recordedAt: iso });

const session = {
  id: "ses_01m9",
  agentId: "agt_1",
  externalId: null,
  harness: "claude-code",
  cwd: null,
  metadata: { title: "Fix the build" },
  config: { model: "claude-opus-5-5", effort: null, permissionMode: null },
  createdAt: "2026-12-14T10:00:00.000Z",
  deleted: false,
  summary: {
    running: true,
    lastTurn: null,
    queued: 0,
    pendingQuestions: [],
    background: { threads: [], tasks: [] },
    turns: 1,
    turnsDurationMs: 0,
    lastActivityAt: "2026-12-14T10:05:00.000Z",
  },
} as unknown as Session;

const child = {
  id: "a8cb82871a275031c",
  kind: "subagent",
  parentThreadId: "main",
  agentType: "general-purpose",
  description: "BG sleeper",
  prompt: "Run sleep 120",
  background: true,
  state: "running",
  reason: null,
  startedAt: stamp("2026-12-14T10:01:00.000Z"),
  endedAt: null,
  openTurnId: "trn_child",
  model: "claude-sonnet-5",
  totalTokens: 100,
  result: null,
  error: null,
  position: "0002",
} as unknown as Thread;

let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  harness.publishedThreadIds = [];
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  Object.assign(harness, {
    scopes: [],
    session,
    sessionError: null,
    thread: child,
    threadError: null,
    timelineThreadIds: [],
    timelineThreads: new Map(),
    timelineTasks: [],
    binding: null,
    watermarks: 0,
    unavailable: 0,
    canOperateThreads: true,
    requestThreadIds: [],
    stopSessions: [],
    alerts: [],
    readStates: new Map(),
  });
  harness.stop.mockReset();
  harness.dispatch.mockClear();
  root = createRoot(document.createElement("div"));
});

afterEach(() => {
  act(() => root.unmount());
});

const renderRoute = (threadId: string) =>
  act(() =>
    root.render(
      <ThreadRouteScreen
        {...({
          route: { key: "Thread-1", name: "Thread", params: { environmentId: "agt_1", threadId } },
        } as unknown as Parameters<typeof ThreadRouteScreen>[0])}
      />,
    ),
  );

it.each(["ses_01m9", "ses_01m9~a8cb82871a275031c"])(
  "rejects a mismatched watch for %s before rendering a composer, recording a visit or starting a draft",
  (id) => {
    harness.session = { ...session, agentId: "agt_other" };
    renderRoute(id);
    expect(harness.unavailable).toBeGreaterThan(0);
    expect(harness.binding).toBeNull();
    expect(harness.publishedThreadIds).toEqual([]);
    expect(harness.watermarks).toBe(0);
    expect(harness.dispatch).not.toHaveBeenCalled();
  },
);

it("opens a subagent's thread read only, in its session, with the subagent bar's facts", async () => {
  harness.timelineThreads.set(child.id, child);
  harness.thread = undefined;
  renderRoute("ses_01m9~a8cb82871a275031c");
  expect(harness.binding).toBeNull();
  expect(harness.publishedThreadIds).toEqual([]);

  harness.thread = child;
  renderRoute("ses_01m9~a8cb82871a275031c");
  expect(harness.scopes).toContain("ses_01m9");
  expect(harness.timelineThreadIds).toContain("a8cb82871a275031c");
  const binding = harness.binding!;
  const thread = binding.selectedThread as Parameters<typeof isProviderNativeSubagentThread>[0] & {
    readonly id: string;
    readonly title: string;
    readonly lineage: { readonly parentThreadId: string };
    readonly source: Parameters<typeof isProviderNativeSubagentThread>[0];
  };
  expect(thread.id).toBe("ses_01m9~a8cb82871a275031c");
  expect(harness.publishedThreadIds).toContain("a8cb82871a275031c");
  expect(thread.title).toContain("BG sleeper");
  expect(thread.lineage.parentThreadId).toBe("ses_01m9");
  expect(isProviderNativeSubagentThread(thread.source)).toBe(true);
  expect(binding.providerSubagentStatus).toEqual({
    status: "running",
    startedAt: "2026-12-14T10:01:00.000Z",
    completedAt: null,
  });
  expect(harness.requestThreadIds).toContain("a8cb82871a275031c");
  expect(binding.activePendingUserInput).toEqual({ requestId: "question-of-a8cb82871a275031c" });
  expect(binding.canOperateThread).toBe(true);
  expect(binding.childThreadInputs).toEqual([]);
  expect(binding.queuedMessages).toEqual([]);
  expect(binding.canStopThread).toBe(true);
  await act(async () => (binding.onStopThread as () => void)());
  expect(harness.stopSessions).toEqual(["ses_01m9"]);
  expect(harness.stop).toHaveBeenCalledWith({ target: { threadId: "a8cb82871a275031c" } });
  expect(harness.watermarks).toBe(0);
});

it("says so when a subagent's stop was not taken", async () => {
  harness.stop.mockRejectedValueOnce(new Error("gone"));
  renderRoute("ses_01m9~a8cb82871a275031c");
  await act(async () => (harness.binding!.onStopThread as () => void)());
  expect(harness.alerts).toEqual(["Could not stop the agent"]);
});

it("offers no Stop for one agent of a workflow, or to a user who may not operate threads", () => {
  harness.thread = { ...child, kind: "workflow_agent" };
  renderRoute("ses_01m9~a8cb82871a275031c");
  expect(harness.binding!.canStopThread).toBe(false);
  harness.thread = child;
  harness.canOperateThreads = false;
  renderRoute("ses_01m9~a8cb82871a275031c");
  expect(harness.binding!.canStopThread).toBe(false);
});

it("says a gone subagent is not found instead of turning into a new task", () => {
  harness.thread = undefined;
  harness.threadError = new PaddockError({ status: 404, code: "not_found", message: "gone" });
  renderRoute("ses_01m9~a8cb82871a275031c");
  expect(harness.binding).toBeNull();
  expect(harness.dispatch).not.toHaveBeenCalled();
  expect(harness.unavailable).toBeGreaterThan(0);
});

it("counts the session's subagents and their tasks as background work", () => {
  harness.timelineThreads = new Map([[child.id, child]]);
  harness.timelineTasks = [
    {
      id: "task_sub",
      threadId: child.id,
      kind: "shell",
      command: "sleep 240",
      description: null,
      state: "running",
      startedAt: stamp("2026-12-14T10:02:00.000Z"),
      endedAt: null,
      output: null,
    },
  ];
  renderRoute("ses_01m9");
  const binding = harness.binding!;
  const thread = binding.selectedThread as { readonly pendingBackgroundTasks: unknown };
  expect(thread.pendingBackgroundTasks).toEqual([
    {
      taskId: child.id,
      kind: "subagent",
      description: "BG sleeper",
      childThreadId: "ses_01m9~a8cb82871a275031c",
    },
    { taskId: "task_sub", kind: "command", description: "sleep 240", command: "sleep 240" },
  ]);
});

it("places the session by the viewer's own read state, also when no list row holds it", () => {
  harness.session = {
    ...session,
    metadata: { title: "Fix the build", pinned: "2026-12-14T09:00:00.000Z" },
    summary: { ...session.summary, running: false },
  };
  const visit = {
    sessionId: "ses_01m9",
    lastVisitedAt: "2026-12-14T10:06:00.000Z",
    markedUnread: false,
  };
  const placement = () => {
    const thread = harness.binding!.selectedThread as {
      readonly pinnedAt: string | null;
      readonly settledOverride: string | null;
      readonly snoozedUntil: string | null;
      readonly lastVisitedAt?: string | null;
    };
    return [thread.pinnedAt, thread.settledOverride, thread.snoozedUntil, thread.lastVisitedAt];
  };
  harness.readStates.set("ses_01m9", {
    ...visit,
    settledAt: "2026-12-14T10:07:00.000Z",
    snoozedUntil: "2999-01-01T00:00:00.000Z",
  });
  renderRoute("ses_01m9");
  expect(placement()).toEqual([
    null,
    "settled",
    "2999-01-01T00:00:00.000Z",
    "2026-12-14T10:06:00.000Z",
  ]);
  harness.readStates.set("ses_01m9", { ...visit, pinnedAt: "2026-12-14T10:08:00.000Z" });
  renderRoute("ses_01m9");
  expect(placement()).toEqual(["2026-12-14T10:08:00.000Z", null, null, "2026-12-14T10:06:00.000Z"]);
});

it("lists only a subagent's own tasks as its background work", () => {
  const task = (id: string, threadId: string) => ({
    id,
    threadId,
    kind: "shell",
    command: `run ${id}`,
    description: null,
    state: "running",
    startedAt: stamp("2026-12-14T10:02:00.000Z"),
    endedAt: null,
    output: null,
  });
  harness.timelineThreads = new Map([[child.id, child]]);
  harness.timelineTasks = [task("task_main", "main"), task("task_sub", child.id)];
  renderRoute("ses_01m9~a8cb82871a275031c");
  const thread = harness.binding!.selectedThread as { readonly pendingBackgroundTasks: unknown };
  expect(thread.pendingBackgroundTasks).toEqual([
    { taskId: "task_sub", kind: "command", description: "run task_sub", command: "run task_sub" },
  ]);
});

it("names the session's child threads that wait for an answer on the main thread", () => {
  harness.session = {
    ...session,
    summary: {
      ...session.summary,
      pendingQuestions: [
        { id: "evt_child", threadId: child.id, turnId: "trn_child", questions: [] },
        { id: "evt_main", threadId: "main", turnId: "trn_main", questions: [] },
      ],
    },
  };
  harness.timelineThreads = new Map([[child.id, { ...child, parentThreadId: "parent" }]]);
  renderRoute("ses_01m9");
  expect(harness.requestThreadIds).toContain("main");
  const inputs = harness.binding!.childThreadInputs as ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly environmentId: string;
  }>;
  expect(inputs.map((input) => [input.environmentId, input.id, input.title])).toEqual([
    ["agt_1", "ses_01m9~a8cb82871a275031c", "BG sleeper"],
  ]);
});
