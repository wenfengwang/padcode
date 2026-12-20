import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  atom: (key: string) => ({ key }),
  values: new Map<string, unknown>(),
  upgradeAgent: vi.fn(async (_agentId: string) => ({})),
  refreshAgents: vi.fn(),
  refreshAgentHarnesses: vi.fn(),
  runCommand: vi.fn(async (_input: unknown) => ({ _tag: "Success" })),
  refreshTemplate: vi.fn(),
  refreshNoTemplate: vi.fn(),
  alerts: [] as unknown[][],
  rowProps: null as null | { readonly onRemove: (environmentId: string) => void },
  removePress: vi.fn(),
  leave: vi.fn(),
  focused: true,
  refreshed: [] as string[],
  listeners: new Set<() => void>(),
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ goBack: vi.fn(), isFocused: () => harness.focused }),
}));
vi.mock("./settings-navigation", () => ({ leaveSettingsPage: harness.leave }));
vi.mock("../layout/workspace/workspace-selection-store", () => ({
  workspaceHasColumns: () => false,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@effect/atom-react", async () => {
  const { useSyncExternalStore } = await import("react");
  const subscribe = (listener: () => void) => {
    harness.listeners.add(listener);
    return () => harness.listeners.delete(listener);
  };
  return {
    useAtomValue: (value: { key: string }) =>
      useSyncExternalStore(subscribe, () => harness.values.get(value.key) ?? null),
    useAtom: () => [null, vi.fn()],
    useAtomRefresh: (value: { key: string }) => {
      harness.refreshed.push(value.key);
      return value.key === "noTemplate" ? harness.refreshNoTemplate : harness.refreshTemplate;
    },
  };
});
vi.mock("../../components/ui/Dialog", () => ({
  alert: (...args: unknown[]) => harness.alerts.push(args),
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: ({ children }: { children?: ReactNode }) => <p>{children}</p>,
}));
vi.mock("../../components/ProviderIcon", () => ({ ProviderIcon: () => null }));
vi.mock("../../components/ui/ScreenScrollView", () => ({
  ScreenScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: ({
    label,
    disabled,
    loading,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    loading?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled || loading} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsScreen", () => ({
  SettingsScreen: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({ title, children }: { title: string; children?: ReactNode }) => (
    <section aria-label={title}>{children}</section>
  ),
}));
vi.mock("../connection/ConnectionEnvironmentRow", () => ({
  ConnectionEnvironmentRow: (props: NonNullable<typeof harness.rowProps>) => {
    harness.rowProps = props;
    return null;
  },
}));
vi.mock("./EnvironmentRoutesSection", () => ({ EnvironmentRoutesSection: () => null }));
vi.mock("./MachinesSection", () => ({ MachinesSection: () => null }));
vi.mock("./OutdatedServerUpdateSection", () => ({ OutdatedServerUpdateSection: () => null }));
vi.mock("./environmentUpdateCheck", () => ({
  environmentReleaseCheckAtom: () => harness.atom("release"),
  releaseCheckValue: () => null,
}));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("../../state/atom-registry", () => ({
  appAtomRegistry: { get: () => ({ agent: { role: "owner" } }) },
}));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => harness.runCommand }));
vi.mock("../../state/server", () => ({
  serverEnvironment: {
    configValueAtom: () => harness.atom("config"),
    updateStateAtom: () => harness.atom("updateState"),
    updateServer: {},
    updateProvider: {},
    refreshProviders: {},
  },
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: { presentationAtom: () => harness.atom("presentation") },
}));
vi.mock("../../state/session", () => ({
  environmentSession: {
    sessionStateValueAtom: () => harness.atom("session"),
    sessionStateAtom: () => harness.atom("sessionResult"),
  },
  useEnvironmentScope: () => false,
  readEnvironmentScope: () => false,
}));
vi.mock("../../state/use-remote-environment-registry", async () => {
  const { EnvironmentId } = await import("@t3tools/contracts");
  return {
    useRemoteConnections: () => ({
      connectedEnvironments: [
        {
          environmentId: EnvironmentId.make("agt_detail"),
          environmentLabel: "Agent one",
          displayUrl: "",
          isRelayManaged: false,
          isEnabled: true,
          connectionState: "connected",
          connectionError: null,
          connectionErrorTraceId: null,
        },
      ],
      onRemoveEnvironmentPress: harness.removePress,
    }),
  };
});
vi.mock("../../state/agents", async () => {
  const { createAgentCommands } = await import("@t3tools/client-runtime/agents/commands");
  const { toPadcodeApiError } = await import("../../padcodeApi");
  return {
    agentDirectoryAtom: harness.atom("agents"),
    agentSandboxStatusAtom: () => harness.atom("sandbox"),
    refreshAgentModels: { label: "refresh-agent-models", run: vi.fn() },
    agentCommands: createAgentCommands({
      api: {
        createAgent: vi.fn(),
        renameAgent: vi.fn(),
        deleteAgent: vi.fn(),
        upgradeAgent: harness.upgradeAgent,
      },
      toError: toPadcodeApiError,
      isGone: () => false,
      directory: {
        agentEntryAtom: harness.atom as never,
        refreshAgentDirectory: harness.refreshAgents,
      },
    }),
  };
});
vi.mock("../../state/agentFiles", () => ({
  useAgentAccess: () => ({
    canReadFiles: true,
    canWriteFiles: true,
    canOperateThreads: true,
    canUseTerminal: true,
    isPending: false,
    error: null,
  }),
}));
vi.mock("../../state/agentDetail", () => ({
  padcodeTemplateAtom: harness.atom("template"),
  noTemplateAtom: harness.atom("noTemplate"),
  agentHarnessRowsAtom: (agentId: string | null) =>
    harness.atom(agentId === null ? "noHarnessRows" : "harnessRows"),
  refreshAgentHarnesses: harness.refreshAgentHarnesses,
}));

import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { PadcodeApiError } from "../../padcodeApi";
import { SettingsEnvironmentDetailRouteScreen } from "./SettingsEnvironmentDetailRouteScreen";

const agentId = EnvironmentId.make("agt_detail");

beforeEach(() => {
  vi.clearAllMocks();
  harness.focused = true;
  harness.refreshed = [];
  harness.alerts.length = 0;
  harness.values = new Map<string, unknown>([
    ["updateState", { status: "idle" }],
    ["sessionResult", AsyncResult.initial(true)],
    [
      "agents",
      AsyncResult.success([
        {
          environmentId: agentId,
          label: "Agent one",
          agent: {
            id: agentId,
            role: "owner",
            template: { name: "padcode", version: 2 },
            sandbox: { state: "sleeping" },
          },
        },
      ]),
    ],
    ["sandbox", { state: "asleep" }],
    ["template", AsyncResult.success({ name: "padcode", version: 3 })],
    [
      "harnessRows",
      AsyncResult.success([
        {
          provider: {
            instanceId: ProviderInstanceId.make("claude-code"),
            driver: ProviderDriverKind.make("paddock"),
            displayName: "Claude Code",
          },
          modelCount: 12,
        },
      ]),
    ],
  ]);
});

function mountDetail() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const el = document.createElement("div");
  const root = createRoot(el);
  act(() =>
    root.render(
      <SettingsEnvironmentDetailRouteScreen
        route={{ params: { environmentId: agentId } } as never}
      />,
    ),
  );
  const button = (name: string) =>
    [...el.querySelectorAll("button")].find((candidate) => candidate.textContent === name);
  return { el, button, unmount: () => act(() => root.unmount()) };
}

it("keeps shared work available without showing management on a joined server", () => {
  harness.values.set(
    "agents",
    AsyncResult.success([
      {
        environmentId: agentId,
        agent: { id: agentId, role: "member", template: { name: "padcode", version: 2 } },
      },
    ]),
  );
  const detail = mountDetail();
  try {
    expect(detail.el.textContent).toContain("12 models");
    expect(detail.button("Upgrade")).toBeUndefined();
    expect(detail.button("Members")).toBeUndefined();
  } finally {
    detail.unmount();
  }
});

it("an agent's detail page shows its template version, sandbox state and harnesses", () => {
  const detail = mountDetail();
  try {
    const text = detail.el.textContent ?? "";
    expect(text).not.toContain("Checking permissions");
    expect(text).toContain("Version 2");
    expect(text).toContain("Sleeping");
    expect(text).toContain("Version 3 is available.");
    expect(text).toContain("Claude Code");
    expect(text).toContain("12 models");
    expect(text).not.toContain("Version unknown");
  } finally {
    detail.unmount();
  }
});

it("Upgrade moves the agent to the current template like web, and reports a failure", async () => {
  const detail = mountDetail();
  try {
    const pendingUpgrade = Promise.withResolvers<object>();
    harness.upgradeAgent.mockReturnValueOnce(pendingUpgrade.promise);
    act(() => {
      detail.button("Upgrade")!.click();
      detail.button("Upgrade")!.click();
    });
    expect(harness.upgradeAgent).toHaveBeenCalledExactlyOnceWith(agentId);
    expect(detail.button("Upgrading…")?.disabled).toBe(true);
    await act(async () => {
      pendingUpgrade.resolve({});
      await pendingUpgrade.promise;
    });
    expect(harness.refreshAgents).toHaveBeenCalledOnce();
    expect(harness.refreshAgentHarnesses).toHaveBeenCalledWith(agentId);
    expect(detail.button("Upgrade")?.disabled).toBe(false);

    harness.upgradeAgent.mockRejectedValueOnce(
      new PadcodeApiError({ status: 502, code: "upgrade_failed", message: "Setup failed" }),
    );
    await act(async () => detail.button("Upgrade")!.click());
    expect(harness.alerts).toEqual([["Could not upgrade Agent one", "Setup failed"]]);
  } finally {
    detail.unmount();
  }
});

it("Check for updates reads the template again and Refresh providers reads the harnesses again", async () => {
  harness.values.set("template", AsyncResult.success({ name: "padcode", version: 2 }));
  const detail = mountDetail();
  try {
    expect(detail.el.textContent).toContain("You are up to date.");
    expect(detail.button("Upgrade")).toBeUndefined();

    act(() => detail.button("Check for updates")!.click());
    expect(harness.refreshTemplate).toHaveBeenCalledOnce();

    await act(async () => detail.button("Refresh providers")!.click());
    expect(harness.runCommand).toHaveBeenCalledWith({ environmentId: agentId });
  } finally {
    detail.unmount();
  }
});

it("Check for updates reads the template again when the agent list arrives after the first render", () => {
  const listed = harness.values.get("agents");
  harness.values.set("agents", AsyncResult.initial(true));
  harness.values.set("noTemplate", AsyncResult.initial());
  harness.values.set("noHarnessRows", AsyncResult.success([]));
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const el = document.createElement("div");
  const root = createRoot(el);
  try {
    act(() =>
      root.render(
        <SettingsEnvironmentDetailRouteScreen
          route={{ params: { environmentId: agentId } } as never}
        />,
      ),
    );
    expect(harness.refreshed).toEqual(["noTemplate"]);

    harness.values.set("agents", listed);
    act(() => {
      for (const listener of harness.listeners) listener();
    });
    expect(harness.refreshed).toEqual(["noTemplate", "template"]);
    const check = [...el.querySelectorAll("button")].find(
      (candidate) => candidate.textContent === "Check for updates",
    );
    act(() => check!.click());
    expect(harness.refreshTemplate).toHaveBeenCalledOnce();
    expect(harness.refreshNoTemplate).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});

it("an agent without a template, an awake or lost sandbox, and a failed template read", () => {
  const agents = (template: unknown, state: string) =>
    AsyncResult.success([
      {
        environmentId: agentId,
        label: "Agent one",
        agent: { id: agentId, template, sandbox: { state } },
      },
    ]);
  harness.values.set("agents", agents(null, "awake"));
  harness.values.set("sandbox", { state: "awake" });
  let detail = mountDetail();
  try {
    expect(detail.el.textContent).toContain("No template");
    expect(detail.el.textContent).toContain("Awake");
    expect(detail.el.textContent).not.toContain("You are up to date.");
    expect(detail.button("Upgrade")).toBeUndefined();
  } finally {
    detail.unmount();
  }

  harness.values.set("agents", agents({ name: "padcode", version: 2 }, "lost"));
  harness.values.set("sandbox", { state: "lost" });
  harness.values.set(
    "template",
    AsyncResult.failure(
      Cause.fail(new PadcodeApiError({ status: 502, code: "bad_gateway", message: "Try later" })),
    ),
  );
  detail = mountDetail();
  try {
    expect(detail.el.textContent).toContain("Sandbox lost");
    expect(detail.el.textContent).toContain("Try later");
    expect(detail.button("Upgrade")).toBeUndefined();
  } finally {
    detail.unmount();
  }
});

it("a T3 environment's detail page keeps T3's version and asks Paddock nothing", () => {
  harness.values.set("agents", AsyncResult.success([]));
  harness.values.delete("sandbox");
  harness.values.set("config", {
    environment: { serverVersion: "1.2.3", capabilities: {} },
    providers: [],
  });
  harness.values.set(
    "template",
    AsyncResult.failure(
      Cause.fail(new PadcodeApiError({ status: 502, code: "bad_gateway", message: "Try later" })),
    ),
  );
  harness.values.set("noTemplate", AsyncResult.initial());
  harness.values.set("noHarnessRows", AsyncResult.success([]));
  const detail = mountDetail();
  try {
    expect(detail.el.textContent).toContain("Version 1.2.3");
    expect(detail.el.textContent).not.toContain("Try later");
    expect(harness.refreshed).not.toContain("template");
    expect(detail.el.textContent).not.toContain("Claude Code");
    expect(detail.el.textContent).not.toContain("Sleeping");
    expect(detail.button("Upgrade")).toBeUndefined();
  } finally {
    detail.unmount();
  }
});

it("deleting the agent from its detail page returns to Servers", () => {
  const detail = mountDetail();
  try {
    harness.rowProps!.onRemove(agentId);
    expect(harness.removePress).toHaveBeenCalledWith(agentId, expect.any(Function));
    const [, onRemoved] = harness.removePress.mock.calls[0] as [string, () => void];
    harness.focused = false;
    onRemoved();
    expect(harness.leave).not.toHaveBeenCalled();
    harness.focused = true;
    onRemoved();
    expect(harness.leave).toHaveBeenCalledWith(expect.anything(), false, "SettingsEnvironments");
  } finally {
    detail.unmount();
  }
});
