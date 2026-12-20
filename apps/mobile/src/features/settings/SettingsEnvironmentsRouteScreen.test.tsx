import { EnvironmentId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

import type { ConnectedEnvironmentSummary } from "../../state/remote-runtime-types";

const harness = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => <>{children}</>,
  promptNewAgent: vi.fn(),
  navigate: vi.fn(),
  signedIn: true,
  connected: null as ReadonlyArray<ConnectedEnvironmentSummary> | null,
  listProps: [] as Array<{
    readonly environments: ReadonlyArray<ConnectedEnvironmentSummary>;
    readonly connectionReadOnly?: boolean;
  }>,
}));

function agent(id: string, label: string): ConnectedEnvironmentSummary {
  return {
    environmentId: EnvironmentId.make(id),
    environmentLabel: label,
    displayUrl: "",
    isRelayManaged: false,
    isEnabled: true,
    connectionState: "connected",
    connectionError: null,
    connectionErrorTraceId: null,
  };
}

vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ navigate: harness.navigate }),
}));
vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
vi.mock("@t3tools/client-runtime/relay", () => ({ managedRelaySessionAtom: {} }));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: harness.Children }));
vi.mock("../../components/ui/RefreshControl", () => ({ RefreshControl: () => null }));
vi.mock("../../lib/useUniwindTheme", () => ({ useUniwindTheme: () => ({}) }));
vi.mock("../../state/relay", () => ({ relayEnvironmentDiscovery: { refresh: {} } }));
vi.mock("../../state/use-atom-command", () => ({ useAtomCommand: () => vi.fn() }));
vi.mock("../../state/agentCommands", () => ({ promptNewAgent: harness.promptNewAgent }));
vi.mock("../../state/padcodeAuthState", () => ({
  usePadcodeAuth: () => ({ status: harness.signedIn ? "signedIn" : "signedOut" }),
}));
vi.mock("../../state/use-remote-environment-registry", () => ({
  useRemoteConnections: () => ({
    connectedEnvironments: harness.connected ?? [
      agent("agt_one", "Agent one"),
      agent("agt_two", "Agent two"),
    ],
    onReconnectEnvironment: vi.fn(),
    onRemoveEnvironmentPress: vi.fn(),
    onSetEnvironmentEnabled: vi.fn(),
    onUpdateEnvironment: vi.fn(),
  }),
}));
vi.mock("../showcase/showcaseEnvironmentRows", () => ({
  applyShowcaseLocalEnvironmentDisplayUrls: (environments: unknown) => environments,
  resolveShowcaseEnvironmentUpdateDisplayUrl: () => "",
  SHOWCASE_AVAILABLE_CLOUD_ENVIRONMENTS: [],
  SHOWCASE_CONNECTED_CLOUD_ENVIRONMENTS: [],
}));
vi.mock("../connection/CloudEnvironmentRows", () => ({ CloudEnvironmentRows: () => null }));
vi.mock("../connection/PullRequestRoutingSettings", () => ({
  PullRequestRoutingSettings: () => null,
}));
vi.mock("./AgentSettingsSection", () => ({
  AgentSettingsSection: () => <p>Agents section</p>,
}));
vi.mock("../connection/LocalEnvironmentList", () => ({
  LocalEnvironmentList: (props: (typeof harness.listProps)[number]) => {
    harness.listProps.push(props);
    return (
      <ul>
        {props.environments.map((environment) => (
          <li key={environment.environmentId}>{environment.environmentLabel}</li>
        ))}
      </ul>
    );
  },
}));
vi.mock("../../components/ui/Button", () => ({
  Button: ({ label, onPress }: { label: string; onPress: () => void }) => (
    <button onClick={onPress}>{label}</button>
  ),
}));
vi.mock("./components/SettingsScreen", () => ({
  SettingsScreen: ({
    children,
    actions,
  }: {
    children?: ReactNode;
    actions?: ReadonlyArray<{ accessibilityLabel: string; onPress: () => void }>;
  }) => (
    <>
      {actions?.map((action) => (
        <button key={action.accessibilityLabel} onClick={action.onPress}>
          {action.accessibilityLabel}
        </button>
      ))}
      {children}
    </>
  ),
}));

import { SettingsEnvironmentsRouteScreen } from "./SettingsEnvironmentsRouteScreen";

it("Servers lists each agent once, read-only for connection settings, and + adds an agent", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const el = document.createElement("div");
  const root = createRoot(el);
  act(() => root.render(<SettingsEnvironmentsRouteScreen />));
  try {
    const labels = [...el.querySelectorAll("li")].map((item) => item.textContent);
    expect(labels).toEqual(["Agent one", "Agent two"]);
    expect(el.textContent).not.toContain("Agents section");
    expect(harness.listProps.at(-1)?.connectionReadOnly).toBe(true);

    const add = [...el.querySelectorAll("button")].find(
      (button) => button.textContent === "New server",
    )!;
    act(() => add.click());
    expect(harness.promptNewAgent).toHaveBeenCalledOnce();
    expect(harness.navigate).not.toHaveBeenCalled();
    act(() =>
      [...el.querySelectorAll("button")]
        .find((button) => button.textContent === "Join server")!
        .click(),
    );
    expect(harness.navigate).toHaveBeenCalledWith("JoinServer");
  } finally {
    act(() => root.unmount());
  }
});

it("Servers sends a signed-out user to sign-in from +", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  harness.signedIn = false;
  harness.connected = [];
  harness.promptNewAgent.mockClear();
  harness.listProps.length = 0;
  const el = document.createElement("div");
  const root = createRoot(el);
  act(() => root.render(<SettingsEnvironmentsRouteScreen />));
  try {
    expect(harness.listProps.at(-1)?.environments).toEqual([]);
    const add = [...el.querySelectorAll("button")].find(
      (button) => button.textContent === "Sign in with Paddock",
    )!;
    act(() => add.click());
    expect(harness.navigate).toHaveBeenCalledWith("SettingsEnvironmentNew");
    expect(harness.promptNewAgent).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    harness.signedIn = true;
    harness.connected = null;
  }
});
