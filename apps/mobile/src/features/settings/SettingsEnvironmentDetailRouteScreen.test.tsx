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
  refreshTemplate: vi.fn(),
  alerts: [] as unknown[][],
}));

vi.mock("react-native", () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (value: { key: string }) => harness.values.get(value.key) ?? null,
  useAtom: () => [null, vi.fn()],
  useAtomRefresh: () => harness.refreshTemplate,
}));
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
vi.mock("../connection/ConnectionEnvironmentRow", () => ({ ConnectionEnvironmentRow: () => null }));
vi.mock("./EnvironmentRoutesSection", () => ({ EnvironmentRoutesSection: () => null }));
vi.mock("./MachinesSection", () => ({ MachinesSection: () => null }));
vi.mock("./OutdatedServerUpdateSection", () => ({ OutdatedServerUpdateSection: () => null }));
vi.mock("./environmentUpdateCheck", () => ({
  environmentReleaseCheckAtom: () => harness.atom("release"),
  releaseCheckValue: () => null,
}));
vi.mock("../../lib/openExternalUrl", () => ({ tryOpenExternalUrl: vi.fn() }));
vi.mock("../../state/atom-registry", () => ({ appAtomRegistry: { get: () => null } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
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
    }),
  };
});
vi.mock("../../state/agents", () => ({
  agentEnvironmentsAtom: harness.atom("agents"),
  refreshAgents: harness.refreshAgents,
}));
vi.mock("../../state/agentFiles", () => ({
  useAgentAccess: () => ({ canRead: true, canOperate: true, isPending: false, error: null }),
}));
vi.mock("../../state/agentDetail", () => ({
  padcodeTemplateAtom: harness.atom("template"),
  agentHarnessRowsAtom: () => harness.atom("harnessRows"),
  refreshAgentHarnesses: harness.refreshAgentHarnesses,
}));
vi.mock("../../padcodeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../padcodeApi")>()),
  upgradeAgent: harness.upgradeAgent,
}));

import { EnvironmentId } from "@t3tools/contracts";
import { PadcodeApiError } from "../../padcodeApi";
import { SettingsEnvironmentDetailRouteScreen } from "./SettingsEnvironmentDetailRouteScreen";

const agentId = EnvironmentId.make("agt_detail");

beforeEach(() => {
  vi.clearAllMocks();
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
            template: { name: "padcode", version: 2 },
            sandbox: { state: "sleeping" },
          },
        },
      ]),
    ],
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
    act(() => detail.button("Upgrade")!.click());
    expect(harness.upgradeAgent).toHaveBeenCalledWith(agentId);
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
    expect(harness.refreshAgentHarnesses).toHaveBeenCalledWith(agentId);
    expect(detail.el.textContent).toContain("Provider status refreshed.");
  } finally {
    detail.unmount();
  }
});
