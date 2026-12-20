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

const agentId = EnvironmentId.make("agt_source_control");
const laptopId = EnvironmentId.make("laptop");
const agentConfig = agentServerConfig({
  agent: { environmentId: agentId, displayName: "Agent" },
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
  settings: {},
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

let environments: EnvironmentPresentation[] = [];
let environmentsReady = true;

vi.mock(import("../../state/agents"), async (original) => ({
  ...(await original()),
  agentEnvironmentIdsAtom: Atom.make((): ReadonlySet<EnvironmentId> => new Set([agentId])),
}));
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: environmentsReady,
    networkStatus: "online" as const,
    environments,
    presentationById: new Map(),
  }),
  usePrimaryEnvironmentId: () => null,
  readEnvironment: (id: EnvironmentId) =>
    environments.find((environment) => environment.environmentId === id) ?? null,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => [],
  useServerConfigs: () => new Map([[agentId, agentConfig]]),
}));

import { SettingsScopeProvider } from "./SettingsScopeContext";
import { SourceControlSettingsPanel } from "./SourceControlSettings";

const CONNECT_PROMPT = /Connect an environment to inspect/;

it("asks to connect an offline T3 environment selected beside an agent", async () => {
  environmentsReady = true;
  environments = [
    presentation(laptopId, "Laptop", "offline", null),
    presentation(agentId, "Agent", "available", agentConfig),
  ];
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <SourceControlSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/source-control" },
  );

  await expect.element(screen.getByText(CONNECT_PROMPT)).toBeVisible();
});

it("asks to add an agent, not to connect an environment, when there are none", async () => {
  environmentsReady = true;
  environments = [];
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <SourceControlSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/source-control" },
  );

  await expect
    .element(screen.getByText("Create a server to see its repositories and source control."))
    .toBeVisible();
  expect(screen.container.textContent).not.toMatch(CONNECT_PROMPT);
});

it("does not ask to connect while only an agent is selected and its config loads", async () => {
  environmentsReady = true;
  environments = [presentation(agentId, "Agent", "available", null)];
  await using screen = await render(
    <SettingsScopeProvider search={{ machine: agentId }} onChange={() => {}}>
      <SourceControlSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/source-control" },
  );

  await expect.element(screen.getByText("Repositories")).toBeVisible();
  expect(screen.container.textContent).not.toMatch(CONNECT_PROMPT);
});

it("does not ask to connect before the agent list is ready", async () => {
  environmentsReady = false;
  environments = [];
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <SourceControlSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/source-control" },
  );

  await expect.element(screen.getByText("Repositories")).toBeVisible();
  expect(screen.container.textContent).not.toMatch(CONNECT_PROMPT);
});

it("keeps a connected T3 environment's source control while the agent list is not ready", async () => {
  environmentsReady = false;
  environments = [presentation(laptopId, "Laptop", "connected", laptopConfig)];
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <SourceControlSettingsPanel />
    </SettingsScopeProvider>,
    { router: "/settings/source-control" },
  );

  await expect
    .element(screen.getByRole("button", { name: "Rescan server environment" }).first())
    .toBeVisible();
});
