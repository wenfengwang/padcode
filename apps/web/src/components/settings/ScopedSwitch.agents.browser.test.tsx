import { agentServerConfig } from "@t3tools/client-runtime/agents/capabilities";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";
import type { EnvironmentPresentation } from "../../state/environments";

const agentId = EnvironmentId.make("agt_scoped_switch");
const laptopId = EnvironmentId.make("laptop");
const agentConfig = agentServerConfig({
  agent: { environmentId: agentId, machineLabel: "Agent" },
  providers: [],
  version: "0.2.0",
});
const laptopConfig = Schema.decodeSync(ServerConfig)({
  environment: {
    environmentId: laptopId,
    label: "Laptop",
    platform: { os: "linux", arch: "x64" },
    serverVersion: "1.0.0",
    orchestrationProtocolVersion: 2,
    capabilities: {},
  },
  auth: {
    policy: "loopback-browser",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["browser-session-cookie"],
    sessionCookieName: "t3_session",
  },
  cwd: "/workspace",
  keybindingsConfigPath: "/workspace/keybindings.json",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/workspace/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
  },
  settings: { keepAwakeWhileAgentsWork: false },
});

function presentation(
  environmentId: EnvironmentId,
  label: string,
  connection: EnvironmentPresentation["connection"]["phase"],
  serverConfig: EnvironmentPresentation["serverConfig"],
): EnvironmentPresentation {
  return {
    environmentId,
    label,
    displayUrl: "",
    relayManaged: false,
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId,
        label,
        httpBaseUrl: "http://localhost:12345",
        wsBaseUrl: "ws://localhost:12345/ws",
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: connection, error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig,
  };
}

const environments = [
  presentation(laptopId, "Laptop", "connected", laptopConfig),
  presentation(agentId, "Agent", "available", agentConfig),
];

vi.mock(import("../../state/agents"), async (original) => ({
  ...(await original()),
  agentEnvironmentIdsAtom: Atom.make((): ReadonlySet<EnvironmentId> => new Set([agentId])),
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments,
    presentationById: new Map(),
  }),
  usePrimaryEnvironmentId: () => laptopId,
  readEnvironment: (id: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === id) ?? null,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
  useServerConfigs: () =>
    new Map([
      [laptopId, laptopConfig],
      [agentId, agentConfig],
    ]),
}));

import { ScopedSwitch } from "./ScopedSwitch";
import { SettingsScopeProvider } from "./SettingsScopeContext";

it("compares a T3-only setting across the T3 environments, not the agents beside them", async () => {
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <ScopedSwitch
        settingKeys={["keepAwakeWhileAgentsWork"]}
        checked={false}
        aria-label="Keep awake while agents work"
      />
    </SettingsScopeProvider>,
    { router: "/settings/maintenance" },
  );

  const control = screen.getByRole("switch", { name: "Keep awake while agents work" });
  await expect.element(control).toBeVisible();
  expect(control.element().getAttribute("aria-checked")).toBe("false");
});
