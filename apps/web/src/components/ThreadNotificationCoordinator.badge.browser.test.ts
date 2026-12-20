import type { Session } from "@paddockai/client";
import { paddockShellSnapshot } from "@t3tools/client-runtime/paddock-sessions";
import type { AnyRouter } from "@tanstack/react-router";
import { EnvironmentId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { fakeTimers, stubGlobal } from "../../test/render";
import { followUpQueuesAtom } from "../state/followUpQueue";
import { RELEASED_COMPLETION_GRACE_MS } from "./ThreadNotificationCoordinator.logic";

const state = vi.hoisted(() => ({
  mode: "notifications",
  inApp: false,
  toast: vi.fn(),
  closeToast: vi.fn(),
  shells: null as unknown as { set: (id: string, value: unknown) => void },
  navigate: vi.fn(),
  sound: vi.fn(),
  unlock: vi.fn(),
  badge: vi.fn(),
  settingsListeners: new Set<() => void>(),
}));
vi.mock(import("./ui/toast"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    toastManager: {
      ...actual.toastManager,
      add: state.toast as never,
      close: state.closeToast as never,
    },
  };
});
// Agents' thread lists as the app reads them: an agent's list is live while it is read without
// an error, and the last list stays while it is not.
const sources = await vi.hoisted(async () => {
  const { Atom } = await import("effect/reactivity");
  const Option = await import("effect/Option");
  interface TestShell {
    readonly status: string;
    readonly snapshot: Option.Option<{ readonly threads: ReadonlyArray<unknown> }>;
  }
  const shellAtom = Atom.family((_id: string) => Atom.make<TestShell | null>(null));
  const environmentIdsAtom = Atom.make<ReadonlyArray<string>>([]);
  const pagedAtom = Atom.family((_id: string) => Atom.make(true));
  return {
    shellAtom,
    environmentIdsAtom,
    pagedAtom,
    agentIdsAtom: Atom.make((get) => new Set(get(environmentIdsAtom))),
    readAtom: Atom.family((id: string) =>
      Atom.make((get) =>
        get(environmentIdsAtom).includes(id) &&
        get(shellAtom(id))?.status === "live" &&
        get(pagedAtom(id))
          ? "read"
          : "unread",
      ),
    ),
    threadsAtom: Atom.family((id: string) =>
      Atom.make((get) => {
        const shell = get(shellAtom(id));
        return shell === null
          ? []
          : Option.getOrElse(shell.snapshot, () => ({ threads: [] })).threads;
      }),
    ),
  };
});
vi.mock(import("../state/agents"), async (original) => ({
  ...(await original()),
  agentEnvironmentIdsAtom: sources.agentIdsAtom as never,
}));
vi.mock(import("../state/paddockSessions"), async (original) => ({
  ...(await original()),
  agentSessionsReadAtom: sources.readAtom as never,
}));
vi.mock(import("../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      environmentThreadsAtom: sources.threadsAtom as never,
      pendingSubagentRequestsAtom: (() => noRequestsAtom) as never,
      get delegatedUnderParentAtom() {
        return noDelegatedAtom as never;
      },
    },
  };
});
vi.mock(import("../hooks/useSettings"), async (original) => ({
  ...(await original()),
  subscribeClientSettings: ((listener: () => void) => {
    state.settingsListeners.add(listener);
    return () => state.settingsListeners.delete(listener);
  }) as never,
  getClientSettings: (() => ({
    notificationMode: state.mode,
    inAppNotificationsEnabled: state.inApp,
  })) as never,
}));
vi.mock(import("../threadNotifications"), async (original) => ({
  ...(await original()),
  playNotificationSound: state.sound,
  unlockNotificationAudio: state.unlock,
  setNotificationBadge: state.badge,
}));

import { startThreadNotifications } from "./ThreadNotificationCoordinator";

let registry: AtomRegistry.AtomRegistry;
const { shellAtom, environmentIdsAtom } = sources;
const noRequestsAtom = Atom.make(new Map());
const noDelegatedAtom = Atom.make<ReadonlySet<string>>(new Set<string>());
state.shells = { set: (id, value) => registry.set(shellAtom(id), value as never) };

class TestNotification extends EventTarget {
  static permission = "granted";
  static sent: TestNotification[] = [];
  close = vi.fn();
  get tag() {
    return this.options.tag ?? "";
  }
  constructor(
    readonly title: string,
    readonly options: NotificationOptions,
  ) {
    super();
    TestNotification.sent.push(this);
  }
}

const thread = {
  id: "thread",
  title: "Test thread",
  archivedAt: null as string | null,
  hasPendingApprovals: false,
  hasPendingUserInput: false,
  pendingRequestId: "request-1",
  session: null as { status: string } | null,
  latestTurn: { turnId: "turn", state: "running", completedAt: null as string | null },
};
let focused = false;
let visibility = "visible";

const SHELL_NOW = DateTime.makeUnsafe("2026-09-13T07:00:00.000Z");

function toV2ThreadShell(input: typeof thread) {
  const latestTurn = input.latestTurn;
  return {
    id: input.id,
    projectId: "project",
    title: input.title,
    providerInstanceId: "codex",
    modelSelection: { instanceId: "codex", model: "gpt-5.4" },
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: {
      rootThreadId: input.id,
      parentThreadId: null,
      relationshipToParent: null,
    },
    forkedFrom: null,
    createdBy: "user",
    creationSource: "web",
    latestRunId: latestTurn.turnId,
    activeRunId: null,
    status:
      latestTurn.state === "completed"
        ? "completed"
        : latestTurn.state === "error" || input.session?.status === "error"
          ? "failed"
          : "running",
    pendingRuntimeRequest: input.hasPendingUserInput
      ? { id: input.pendingRequestId, kind: "user_input", createdAt: SHELL_NOW }
      : input.hasPendingApprovals
        ? { id: input.pendingRequestId, kind: "command", createdAt: SHELL_NOW }
        : null,
    latestVisibleMessage: null,
    latestUserMessageAt: null,
    hasActionableProposedPlan: false,
    itemCount: 0,
    visibleItemCount: 0,
    createdAt: SHELL_NOW,
    updatedAt: SHELL_NOW,
    latestRunRequestedAt: SHELL_NOW,
    latestRunStartedAt: SHELL_NOW,
    latestRunCompletedAt: latestTurn.completedAt
      ? DateTime.makeUnsafe(latestTurn.completedAt)
      : undefined,
    archivedAt: input.archivedAt ? DateTime.makeUnsafe(input.archivedAt) : null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

function shell(overrides: Partial<typeof thread> = {}, ...others: Partial<typeof thread>[]) {
  return {
    status: "live",
    snapshot: Option.some({
      threads: [overrides, ...others].map((override) =>
        toV2ThreadShell({ ...thread, ...override }),
      ),
    }),
  };
}
// The mocked modules read `state` and the focus flags, so every test resets them before
// starting the service.
function setup() {
  vi.clearAllMocks();
  const stack = new AsyncDisposableStack();
  registry = AtomRegistry.make();
  const testRegistry = registry;
  stack.defer(() => testRegistry.dispose());
  state.mode = "notifications";
  state.inApp = false;
  state.settingsListeners.clear();
  registry.set(environmentIdsAtom, ["one", "two"]);
  state.shells.set("one", shell());
  state.shells.set("two", shell());
  focused = false;
  visibility = "visible";
  TestNotification.permission = "granted";
  TestNotification.sent = [];
  stack.use(stubGlobal("Notification", TestNotification));
  stack.use(vi.spyOn(window, "focus").mockImplementation(() => undefined));
  stack.use(vi.spyOn(document, "hasFocus").mockImplementation(() => focused));
  stack.use(
    vi
      .spyOn(document, "visibilityState", "get")
      .mockImplementation(() => visibility as DocumentVisibilityState),
  );
  const routeListeners = new Set<() => void>();
  const route = { params: {} as Record<string, string> };
  const router = {
    state: { matches: [route] },
    navigate: state.navigate,
    subscribe: (_event: string, listener: () => void) => {
      routeListeners.add(listener);
      return () => routeListeners.delete(listener);
    },
  } as unknown as AnyRouter;
  return {
    start: () => {
      stack.defer(startThreadNotifications(testRegistry, router));
    },
    setEnvironmentIds: (ids: ReadonlyArray<string>) => testRegistry.set(environmentIdsAtom, ids),
    openThread: (environmentId: string, threadId: string) => {
      route.params = { environmentId, threadId };
      for (const listener of routeListeners) listener();
    },
    changeSettings: () => {
      for (const listener of state.settingsListeners) listener();
    },
    [Symbol.asyncDispose]: () => stack.disposeAsync(),
  };
}

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "badges %s and clears when notifications are disabled",
  async (flag) => {
    await using app = setup();
    app.start();
    state.shells.set("one", shell({ [flag]: true }));
    expect(state.badge).toHaveBeenLastCalledWith(1);
    const notification = TestNotification.sent[0]!;
    notification.dispatchEvent(new Event("click"));
    expect(state.navigate).toHaveBeenCalledWith({
      to: "/$environmentId/$threadId",
      params: { environmentId: EnvironmentId.make("one"), threadId: "thread" },
    });
    state.mode = "sound";
    app.changeSettings();
    expect(state.badge).toHaveBeenLastCalledWith(0);
    expect(notification.close).toHaveBeenCalled();
  },
);

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "notifies once per %s request, not again as queued runs start behind it",
  async (flag) => {
    await using app = setup();
    app.start();
    const waiting = (turnId: string, pendingRequestId: string) =>
      shell({
        [flag]: true,
        pendingRequestId,
        latestTurn: { turnId, state: "running", completedAt: null },
      });
    state.shells.set("one", waiting("turn-1", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-1"));
    state.shells.set("one", waiting("turn-2", "request-2"));
    expect(TestNotification.sent.map(({ title, options }) => [title, options.body])).toEqual([
      ["Test thread", "Waiting for your answer"],
      ["Test thread", "Waiting for your answer"],
    ]);
  },
);

it.each([
  { title: "New session", shown: "Padcode" },
  { title: "New thread", shown: "New thread" },
])(
  "presents completion notifications and sound as soon as the shell completes (title: $title)",
  async ({ title, shown }) => {
    await using app = setup();
    state.mode = "notifications-and-sound";
    app.start();
    state.shells.set(
      "one",
      shell({
        title,
        latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:00:01.000Z" },
      }),
    );
    expect(TestNotification.sent.map((sent) => [sent.title, sent.options.body])).toEqual([
      [shown, "Finished"],
    ]);
    expect(state.sound).toHaveBeenCalledWith("completion", expect.any(Function));
  },
);

it.each([
  { client: "desktop app", when: "at startup", bridge: {}, beforeGesture: 1 },
  { client: "browser", when: "on the first gesture", bridge: undefined, beforeGesture: 0 },
])("readies notification sound in the $client $when", async ({ bridge, beforeGesture }) => {
  await using app = setup();
  using _bridge = stubGlobal("desktopBridge", bridge);
  state.mode = "sound";
  app.start();
  expect(state.unlock).toHaveBeenCalledTimes(beforeGesture);
  document.dispatchEvent(new Event("pointerdown"));
  expect(state.unlock).toHaveBeenCalledTimes(beforeGesture + 1);
});

it.each([false, true])(
  "presents one completion when a monitor ends with a final wake (disconnected: %s)",
  async (disconnect) => {
    await using app = setup();
    using _timers = fakeTimers();
    state.mode = "notifications-and-sound";
    app.start();
    const watching = (
      turnId: string,
      turnState: string,
      completedAt: string | null,
      latestRunBackgroundWake: boolean,
      pendingBackgroundTasks: ReadonlyArray<{ taskId: string; kind: "monitor" }>,
    ) => ({
      status: "live",
      snapshot: Option.some({
        threads: [
          {
            ...toV2ThreadShell({
              ...thread,
              latestTurn: { turnId, state: turnState, completedAt },
            }),
            latestRunBackgroundWake,
            pendingBackgroundTasks,
          },
        ],
      }),
    });
    const monitor = [{ taskId: "watch", kind: "monitor" as const }];
    const alerts = () => TestNotification.sent.map(({ options }) => options.body);
    state.shells.set(
      "one",
      watching("turn", "completed", "2026-09-13T07:00:01.000Z", false, monitor),
    );
    expect(alerts()).toEqual(["Finished"]);

    state.shells.set("one", watching("wake", "running", null, true, monitor));
    state.shells.set(
      "one",
      watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, monitor),
    );
    expect(alerts()).toEqual(["Finished"]);

    // The adapter drains the roster before the final wake starts.
    state.shells.set("one", watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []));
    expect(alerts()).toEqual(["Finished"]);
    if (disconnect) {
      state.shells.set("one", {
        ...watching("wake", "completed", "2026-09-13T07:00:09.000Z", true, []),
        status: "cached",
      });
      vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
      expect(alerts()).toEqual(["Finished"]);
    }

    state.shells.set("one", watching("final", "running", null, false, []));
    vi.advanceTimersByTime(RELEASED_COMPLETION_GRACE_MS);
    state.shells.set("one", watching("final", "completed", "2026-09-13T07:00:11.000Z", false, []));
    expect(alerts()).toEqual(["Finished", "Finished"]);
    expect(state.sound).toHaveBeenCalledTimes(2);
  },
);

it.each(["hasPendingApprovals", "hasPendingUserInput"] as const)(
  "notifies for offline completion and %s once across reconnects",
  async (flag) => {
    await using app = setup();
    const asking = { id: "asking", title: "Asking", hasPendingApprovals: true };
    const offline = { id: "offline", title: "Offline", [flag]: true };
    const done = {
      id: "done",
      latestTurn: {
        turnId: "done-turn",
        state: "completed",
        completedAt: "2026-09-13T07:00:00.000Z",
      },
    };
    state.shells.set("one", shell({ id: "working" }, { id: "asking" }, { id: "offline" }, done));
    app.start();
    state.shells.set("one", shell({ id: "working" }, asking, { id: "offline" }, done));
    state.shells.set("one", {
      ...shell({ id: "working" }, asking, { id: "offline" }, done),
      status: "cached",
    });

    const completed = {
      id: "working",
      title: "Working",
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    };
    state.shells.set("one", {
      ...shell(completed, asking, offline, done),
      status: "synchronizing",
    });
    state.shells.set("one", shell(completed, asking, offline, done));

    expect(TestNotification.sent.map(({ title, options }) => [title, options.body])).toEqual([
      ["Asking", "Waiting for your answer"],
      ["Working", "Finished"],
      ["Offline", "Waiting for your answer"],
    ]);
    state.shells.set("one", { ...shell(completed, asking, offline, done), status: "cached" });
    state.shells.set("one", shell(completed, asking, offline, done));
    expect(TestNotification.sent.map(({ title, options }) => [title, options.body])).toEqual([
      ["Asking", "Waiting for your answer"],
      ["Working", "Finished"],
      ["Offline", "Waiting for your answer"],
    ]);
  },
);

it.each([false, true])(
  "does not replay a notified completion after reconnect (continued: %s)",
  async (continued) => {
    await using app = setup();
    app.start();
    const completed = shell({
      latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
    });
    state.shells.set("one", completed);
    state.shells.set("one", { ...completed, status: "cached" });
    expect(TestNotification.sent.map(({ options }) => options.body)).toEqual(["Finished"]);
    state.shells.set("one", continued ? shell() : completed);
    expect(TestNotification.sent.map(({ options }) => options.body)).toEqual(["Finished"]);
  },
);

it("opening a thread or removing its environment closes only its in-app toasts, and disabling notifications closes the rest", async () => {
  await using app = setup();
  state.inApp = true;
  focused = true;
  state.toast
    .mockReturnValueOnce("one-completed")
    .mockReturnValueOnce("one-approval")
    .mockReturnValueOnce("one-other")
    .mockReturnValueOnce("two-completed");
  state.shells.set("one", shell({}, { id: "other" }));
  app.start();
  const completed = {
    latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:01:00Z" },
  };
  state.shells.set("one", shell(completed, { id: "other" }));
  state.shells.set("one", shell({ ...completed, hasPendingApprovals: true }, { id: "other" }));
  state.shells.set(
    "one",
    shell({ ...completed, hasPendingApprovals: true }, { ...completed, id: "other" }),
  );
  state.shells.set("two", shell(completed));
  expect(state.toast).toHaveBeenCalledTimes(4);

  app.openThread("one", "thread");
  expect(state.closeToast.mock.calls).toEqual([["one-completed"], ["one-approval"]]);

  app.setEnvironmentIds(["one"]);
  expect(state.closeToast.mock.calls.slice(2)).toEqual([["two-completed"]]);

  state.mode = "off";
  state.inApp = false;
  app.changeSettings();
  expect(state.closeToast.mock.calls.slice(3)).toEqual([["one-other"]]);
});

function paddockSession(summary: Partial<Session["summary"]>): Session {
  return {
    id: "ses_alerts",
    agentId: "one",
    externalId: null,
    harness: "claude-code",
    cwd: null,
    metadata: { title: "Agent thread" },
    config: {
      model: null,
      smallModel: null,
      effort: null,
      speed: null,
      permissionMode: null,
      rules: null,
      env: {},
      mcpServers: [],
      plugins: [],
      marketplaces: [],
      skills: [],
      askUserTimeout: null,
    },
    createdAt: "2026-12-15T10:00:00.000Z",
    deleted: false,
    summary: {
      running: false,
      lastTurn: null,
      queued: 0,
      pendingQuestions: [],
      background: { threads: [], tasks: [] },
      children: { threads: [], tasks: [] },
      turns: 0,
      turnsDurationMs: 0,
      lastActivityAt: "2026-12-15T10:00:00.000Z",
      ...summary,
    },
  };
}

function paddockTurn(
  id: string,
  state: string,
  endedAt: string | null,
  reason: string | null = null,
) {
  return {
    id,
    state,
    reason,
    startedAt: { occurredAt: "2026-12-15T10:01:00.000Z", recordedAt: null },
    endedAt: endedAt === null ? null : { occurredAt: endedAt, recordedAt: null },
  } as NonNullable<Session["summary"]["lastTurn"]>;
}

it("notifies when an agent's session finishes its queued follow-ups, asks a question, or fails", async () => {
  await using app = setup();
  app.start();
  const agentShell = (summary: Partial<Session["summary"]>) => ({
    status: "live",
    snapshot: Option.some(paddockShellSnapshot([paddockSession(summary)])),
  });
  const alerts = () => TestNotification.sent.map(({ title, options }) => [title, options.body]);
  let revision = 0;
  const followUps = (texts: ReadonlyArray<string>, held = false) =>
    registry.set(
      followUpQueuesAtom,
      new Map([
        [
          "ses_alerts",
          {
            sessionId: "ses_alerts",
            revision: ++revision,
            held,
            messages: texts.map((text) => ({
              messageId: `msg_${text}`,
              text,
              metadata: {},
              attachments: [],
              createdAt: "2026-12-15T10:00:00.000Z",
              updatedAt: "2026-12-15T10:00:00.000Z",
              sending: false,
            })),
          },
        ],
      ]),
    );
  state.shells.set("one", agentShell({}));
  followUps(["Then the docs"]);
  state.shells.set(
    "one",
    agentShell({ running: true, lastTurn: paddockTurn("trn_1", "running", null) }),
  );
  state.shells.set(
    "one",
    agentShell({ lastTurn: paddockTurn("trn_1", "completed", "2026-12-15T10:02:00.000Z") }),
  );
  followUps([]);
  expect(alerts()).toEqual([]);
  state.shells.set(
    "one",
    agentShell({ running: true, lastTurn: paddockTurn("trn_q", "running", null) }),
  );
  state.shells.set(
    "one",
    agentShell({ lastTurn: paddockTurn("trn_q", "completed", "2026-12-15T10:02:30.000Z") }),
  );
  expect(alerts()).toEqual([["Agent thread", "Finished"]]);

  followUps(["Refused"]);
  state.shells.set(
    "one",
    agentShell({ running: true, lastTurn: paddockTurn("trn_h", "running", null) }),
  );
  state.shells.set(
    "one",
    agentShell({ lastTurn: paddockTurn("trn_h", "completed", "2026-12-15T10:02:40.000Z") }),
  );
  expect(alerts()).toHaveLength(1);
  followUps(["Refused"], true);
  followUps(["Refused"], true);
  expect(alerts()).toEqual([
    ["Agent thread", "Finished"],
    ["Agent thread", "Finished"],
  ]);
  followUps([]);

  state.shells.set(
    "one",
    agentShell({
      running: true,
      lastTurn: paddockTurn("trn_2", "running", null),
      pendingQuestions: [{ id: "evt_1", threadId: "thr_1", turnId: "trn_2", questions: [] }],
    }),
  );
  expect(alerts().at(-1)).toEqual(["Agent thread", "Waiting for your answer"]);

  state.shells.set(
    "one",
    agentShell({
      lastTurn: paddockTurn("trn_2", "failed", "2026-12-15T10:03:00.000Z", "harness_failed"),
    }),
  );
  expect(alerts().at(-1)).toEqual(["Agent thread", "Failed: Agent failed"]);
  expect(alerts()).toHaveLength(4);
});

it("alerts nothing for a turn Paddock continues after an interruption, and fails one whose sandbox was lost", async () => {
  await using app = setup();
  app.start();
  const agentShell = (summary: Partial<Session["summary"]>) => ({
    status: "live",
    snapshot: Option.some(paddockShellSnapshot([paddockSession(summary)])),
  });
  const alerts = () => TestNotification.sent.map(({ title, options }) => [title, options.body]);
  const turn = (id: string, state: string, reason: string | null = null) =>
    state === "running"
      ? agentShell({ running: true, lastTurn: paddockTurn(id, state, null) })
      : agentShell({ lastTurn: paddockTurn(id, state, "2026-12-15T10:02:00.000Z", reason) });

  state.shells.set("one", agentShell({}));
  state.shells.set("one", turn("trn_1", "running"));
  state.shells.set("one", turn("trn_1", "interrupted", "daemon_restart"));
  expect(alerts()).toEqual([]);
  state.shells.set("one", turn("trn_2", "running"));
  state.shells.set("one", turn("trn_2", "completed"));
  expect(alerts()).toEqual([["Agent thread", "Finished"]]);

  state.shells.set("one", turn("trn_3", "running"));
  state.shells.set("one", turn("trn_3", "interrupted", "cold_boot"));
  state.shells.set("one", turn("trn_4", "running"));
  state.shells.set("one", turn("trn_4", "failed", "harness_failed"));
  expect(alerts().at(-1)).toEqual(["Agent thread", "Failed: Agent failed"]);

  state.shells.set("one", turn("trn_5", "running"));
  state.shells.set("one", turn("trn_5", "interrupted", "sandbox_lost"));
  expect(alerts().at(-1)).toEqual(["Agent thread", "Failed"]);
  expect(alerts()).toHaveLength(3);
});

it("holds an agent's alerts until a recovered session list is read to its last page", async () => {
  await using app = setup();
  app.start();
  const older = { id: "older" };
  state.shells.set("one", shell({}, older));
  state.shells.set("one", { ...shell({}, older), status: "cached" });
  registry.set(sources.pagedAtom("one"), false);
  state.shells.set("one", shell({}));
  state.shells.set(
    "one",
    shell(
      {},
      {
        ...older,
        latestTurn: { turnId: "turn", state: "completed", completedAt: "2026-09-13T07:05:00.000Z" },
      },
    ),
  );
  registry.set(sources.pagedAtom("one"), true);
  expect(TestNotification.sent.map(({ title, options }) => [title, options.body])).toEqual([
    ["Test thread", "Finished"],
  ]);
});
