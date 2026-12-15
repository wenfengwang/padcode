import { EnvironmentId } from "@t3tools/contracts";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import type { ConnectedEnvironmentSummary } from "./remote-runtime-types";

const harness = vi.hoisted(() => ({
  controller: {
    setEnvironmentEnabled: vi.fn(),
    updateEnvironment: vi.fn(),
    removeEnvironment: vi.fn(),
  },
  renameAgentTo: vi.fn(async () => ({ _tag: "Success" })),
  confirmDeleteAgent: vi.fn(),
  alerts: [] as unknown[][],
  environments: [] as ConnectedEnvironmentSummary[],
}));

vi.mock("@effect/atom-react", () => ({ useAtomValue: () => null }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ navigate: vi.fn() }) }));
vi.mock("@t3tools/client-runtime/relay", () => ({
  Discovery: { relayEnvironmentRegistration: () => "unknown" },
}));
vi.mock("../components/ui/Dialog", () => ({
  alert: (...args: unknown[]) => harness.alerts.push(args),
}));
vi.mock("../features/cloud/publicConfig", () => ({ hasCloudPublicConfig: () => false }));
vi.mock("../features/connection/useConnectionController", () => ({
  useConnectionController: () => harness.controller,
}));
vi.mock("../features/connection/useRetryEnvironment", () => ({
  useRetryEnvironment: () => vi.fn(),
}));
vi.mock("./agentCommands", () => ({
  renameAgentTo: harness.renameAgentTo,
  confirmDeleteAgent: harness.confirmDeleteAgent,
}));
vi.mock("./workspace", () => ({
  useWorkspaceConnectionState: () => ({ connectionState: "connected", connectionError: null }),
  useWorkspaceEnvironments: () => harness.environments,
}));
vi.mock("./agents", () => ({ isAgentAtom: () => null }));
vi.mock("./atom-registry", () => ({ appAtomRegistry: { get: () => null } }));
vi.mock("./presentation", () => ({ environmentPresentations: {} }));
vi.mock("./session", () => ({ environmentSession: {} }));
vi.mock("./server", () => ({ serverEnvironment: {} }));
vi.mock("./relay", () => ({ relayEnvironmentDiscovery: {} }));
vi.mock("./padcodeAuth", () => ({ signInToPadcode: vi.fn() }));
vi.mock("../connection/catalog", () => ({ environmentCatalog: {} }));
vi.mock("./remote-environment-projections", () => ({
  createRemoteEnvironmentProjectionAtoms: () => ({}),
}));

import { useRemoteConnections } from "./use-remote-environment-registry";

function environment(id: string, label: string, isRelayManaged: boolean) {
  return {
    environmentId: EnvironmentId.make(id),
    environmentLabel: label,
    displayUrl: "",
    isRelayManaged,
    isEnabled: true,
    connectionState: "connected",
    connectionError: null,
    connectionErrorTraceId: null,
  } satisfies ConnectedEnvironmentSummary;
}

function mountConnections() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const current: { value?: ReturnType<typeof useRemoteConnections> } = {};
  function Probe() {
    current.value = useRemoteConnections();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(<Probe />));
  return { connections: () => current.value!, unmount: () => act(() => root.unmount()) };
}

beforeEach(() => {
  vi.clearAllMocks();
  harness.alerts.length = 0;
  harness.environments = [
    environment("agt_one", "Agent one", false),
    environment("relay_one", "Relay box", true),
  ];
});

it("a server row's Save renames the agent and its Remove deletes the agent, not the T3 pairing", async () => {
  const mounted = mountConnections();
  try {
    await mounted
      .connections()
      .onUpdateEnvironment(EnvironmentId.make("agt_one"), { label: "Agent two", displayUrl: "" });
    expect(harness.renameAgentTo).toHaveBeenCalledWith("agt_one", "Agent one", "Agent two");
    expect(harness.controller.updateEnvironment).not.toHaveBeenCalled();

    const onRemoved = vi.fn();
    mounted.connections().onRemoveEnvironmentPress(EnvironmentId.make("agt_one"), onRemoved);
    expect(harness.confirmDeleteAgent).toHaveBeenCalledWith("agt_one", "Agent one", onRemoved);
    expect(harness.alerts).toEqual([]);
    expect(harness.controller.removeEnvironment).not.toHaveBeenCalled();
  } finally {
    mounted.unmount();
  }
});

it("a T3 Connect relay row keeps T3's removal dialog", () => {
  const mounted = mountConnections();
  try {
    mounted.connections().onRemoveEnvironmentPress(EnvironmentId.make("relay_one"));
    expect(harness.confirmDeleteAgent).not.toHaveBeenCalled();
    expect(harness.alerts).toHaveLength(1);
    expect(harness.alerts[0]![0]).toBe("Remove from this device?");
  } finally {
    mounted.unmount();
  }
});
