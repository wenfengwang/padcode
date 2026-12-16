import { RegistryProvider } from "@effect/atom-react";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import { EnvironmentId, ProjectId, ServerConfig } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { page } from "vite-plus/test/browser";
import { expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import "../../index.css";
import { ensureClientSettingsHydrated } from "../../hooks/useSettings";
import { buildSidebarProjectSnapshots } from "../../sidebarProjectGrouping";
import type { EnvironmentPresentation } from "../../state/environments";
import type { Project } from "../../types";

const environmentId = EnvironmentId.make("agt_workspace_defaults");
const config = Schema.decodeSync(ServerConfig)({
  environment: {
    environmentId,
    label: "Agent",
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
  cwd: "/home/user/workspace",
  keybindingsConfigPath: "/home/user/workspace",
  keybindings: [],
  issues: [],
  providers: [],
  availableEditors: [],
  observability: {
    logsDirectoryPath: "/home/user/logs",
    localTracingEnabled: false,
    otlpTracesEnabled: false,
    otlpMetricsEnabled: false,
  },
  settings: { defaultThreadEnvMode: "worktree" },
});
const environments: EnvironmentPresentation[] = [
  {
    environmentId,
    label: "Agent",
    displayUrl: "http://localhost:12345",
    relayManaged: false,
    entry: {
      target: new PrimaryConnectionTarget({
        environmentId,
        label: "Agent",
        httpBaseUrl: "http://localhost:12345",
        wsBaseUrl: "ws://localhost:12345/ws",
      }),
      profile: Option.none(),
      enabled: true,
    },
    connection: { phase: "connected", error: null, traceId: null },
    refusedRouteIds: [],
    serverConfig: config,
  },
];
const projectId = ProjectId.make("/home/user/workspace/api");
const projects: Project[] = [
  {
    id: projectId,
    environmentId,
    title: "api",
    workspaceRoot: "/home/user/workspace/api",
    repositoryIdentity: null,
    defaultModelSelection: null,
    defaultThreadEnvMode: "local",
    scripts: [],
    createdAt: "2026-12-15T00:00:00.000Z",
    updatedAt: "2026-12-15T00:00:00.000Z",
  },
];
const saved = vi.hoisted(() => [] as unknown[]);
const catalog = vi.hoisted(() => ({
  state: "loaded" as "reading" | "failed" | "loaded",
  directory: "loaded" as "reading" | "loaded",
}));

vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments,
    presentationById: new Map(),
  }),
  useConnectionEnvironments: () => ({
    isReady: true,
    networkStatus: "online" as const,
    environments,
    presentationById: new Map(),
  }),
  usePrimaryEnvironmentId: () => environmentId,
  usePrimaryEnvironment: () => environments[0]!,
  readEnvironment: () => environments[0]!,
}));
vi.mock(import("../../state/agents"), async (original) => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  const Cause = await import("effect/Cause");
  const agent = EnvironmentId.make("agt_workspace_defaults");
  return {
    ...(await original()),
    agentEnvironmentIdsAtom: Atom.make(new Set([agent])),
    agentDirectoryAtom: Atom.make(() =>
      catalog.directory === "reading" ? AsyncResult.initial(true) : AsyncResult.success([]),
    ) as never,
    isAgentAtom: ((id: EnvironmentId | null) => Atom.make(id === agent)) as never,
    agentModelCatalogAtom: (() =>
      Atom.make(
        catalog.state === "reading"
          ? AsyncResult.initial(true)
          : catalog.state === "failed"
            ? AsyncResult.failure(Cause.fail(new Error("Paddock is unreachable")))
            : AsyncResult.success(null),
      )) as never,
  };
});
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => projects,
  useServerConfigs: () => new Map([[environmentId, config]]),
}));
vi.mock(import("../../state/use-atom-command"), async (original) => {
  const actual = await original();
  const { agentProjectCommands } = await import("../../state/projects");
  return {
    ...actual,
    useAtomCommand: ((command: unknown, options: never) =>
      command === agentProjectCommands.updateWorkspace
        ? async (input: unknown) => {
            saved.push(input);
            return AsyncResult.success(undefined);
          }
        : actual.useAtomCommand(command as never, options)) as typeof actual.useAtomCommand,
  };
});

import { ProjectDefaultsSettings, WorktreeSubmodulesRow } from "./ProjectDefaultsSettings";
import { SettingsScopeProvider } from "./SettingsScopeContext";
import { useComparedSettingsTargets } from "./useScopedSettings";

const [group] = buildSidebarProjectSnapshots({
  projects,
  settings: DEFAULT_CLIENT_SETTINGS,
  primaryEnvironmentId: environmentId,
  resolveEnvironmentLabel: () => "Agent",
});

it("shows and saves an agent workspace's own new-thread workspace", async () => {
  await ensureClientSettingsHydrated();
  await using screen = await render(
    <SettingsScopeProvider search={{ project: group!.projectKey }} onChange={() => {}}>
      <ProjectDefaultsSettings category="project" />
    </SettingsScopeProvider>,
    { router: "/settings/general" },
  );

  const trigger = screen.getByRole("combobox", { name: "Default workspace" });
  await expect.element(trigger).toHaveTextContent("Current checkout");
  const row = trigger.element().closest('[data-slot="settings-row"]')!;
  expect(trigger.element().closest("[inert]")).toBeNull();
  expect(row.textContent).not.toContain("Applies to all workspaces");

  await trigger.click();
  await page.getByRole("option", { name: "New worktree" }).click();
  await expect
    .poll(() => saved)
    .toContainEqual({
      environmentId,
      input: { projectId, defaultThreadEnvMode: "worktree" },
    });

  await screen.getByRole("button", { name: "Reset Workspace to default" }).click();
  await expect
    .poll(() => saved)
    .toContainEqual({
      environmentId,
      input: { projectId, defaultThreadEnvMode: null },
    });
});

function ComparedTargets(props: { readonly keys: readonly string[] }) {
  const { targets } = useComparedSettingsTargets(props.keys);
  return (
    <p data-testid={props.keys.join(",")}>
      {targets.map((target) => target.environmentId).join(",")}
    </p>
  );
}

it("compares user-level settings and an agent workspace's own default across its agents", async () => {
  await ensureClientSettingsHydrated();
  const probes = (
    <>
      <ComparedTargets keys={["sidebarAutoSettleOnMerge"]} />
      <ComparedTargets keys={["defaultThreadEnvMode"]} />
      <ComparedTargets keys={["keepAwakeWhileAgentsWork"]} />
    </>
  );
  await using workspace = await render(
    <SettingsScopeProvider search={{ project: group!.projectKey }} onChange={() => {}}>
      {probes}
    </SettingsScopeProvider>,
    { router: "/settings/threads" },
  );
  await expect
    .element(workspace.getByTestId("sidebarAutoSettleOnMerge"))
    .toHaveTextContent(environmentId);
  await expect
    .element(workspace.getByTestId("defaultThreadEnvMode"))
    .toHaveTextContent(environmentId);
  expect(workspace.getByTestId("keepAwakeWhileAgentsWork").element().textContent).toBe("");

  await workspace.rerender(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      {probes}
    </SettingsScopeProvider>,
  );
  await expect
    .element(workspace.getByTestId("sidebarAutoSettleOnMerge"))
    .toHaveTextContent(environmentId);
  expect(workspace.getByTestId("defaultThreadEnvMode").element().textContent).toBe("");
});

it("shows T3-only defaults as unavailable, not mixed, when only agents are selected", async () => {
  await ensureClientSettingsHydrated();
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <ProjectDefaultsSettings category="general" />
      <WorktreeSubmodulesRow />
    </SettingsScopeProvider>,
    { router: "/settings/general" },
  );

  await expect
    .element(screen.getByRole("combobox", { name: "Default workspace" }))
    .toHaveTextContent("Unavailable");
  await expect
    .element(screen.getByRole("combobox", { name: "Worktree submodules" }))
    .toHaveTextContent("Unavailable");
  expect(screen.container.textContent).not.toContain("Mixed");
});

it("keeps the settings Padcode does not keep inert and without a value", async () => {
  await ensureClientSettingsHydrated();
  await using screen = await render(
    <SettingsScopeProvider search={{}} onChange={() => {}}>
      <ProjectDefaultsSettings category="general" />
      <ProjectDefaultsSettings category="source-control" />
    </SettingsScopeProvider>,
    { router: "/settings/general" },
  );

  const permissions = screen.getByRole("combobox", { name: "Default permissions" });
  await expect.element(permissions).toHaveTextContent("Unavailable");
  expect(permissions.element().closest("[inert]")).not.toBeNull();
  const fallback = [...screen.container.querySelectorAll('[data-slot="settings-row"]')].find(
    (row) => row.textContent?.includes("Fallback model"),
  );
  expect(fallback?.querySelector("[inert]")).toBeInstanceOf(HTMLElement);
  expect(fallback?.textContent).not.toContain("None");
  for (const name of ["Default automatic pull", "Remove agent credits when merging"]) {
    const toggle = screen.getByRole("switch", { name });
    await expect.element(toggle).not.toBeChecked();
    expect(toggle.element().closest("[inert]")).not.toBeNull();
  }
  expect(screen.container.textContent).not.toContain("Mixed");
});

it("says the agent's models are being read, or could not be read, instead of No providers available", async () => {
  await ensureClientSettingsHydrated();
  const modelRow = async (state: typeof catalog.state) => {
    catalog.state = state;
    await using screen = await render(
      <SettingsScopeProvider search={{}} onChange={() => {}}>
        <ProjectDefaultsSettings category="general" />
      </SettingsScopeProvider>,
      { router: "/settings/general" },
    );
    const row = [...screen.container.querySelectorAll('[data-slot="settings-row"]')].find(
      (element) => element.textContent?.startsWith("Model"),
    );
    return row?.textContent ?? "";
  };

  expect(await modelRow("reading")).toContain("Reading the agent's models.");
  expect(await modelRow("failed")).toContain("Could not read the agent's models.");
  const loaded = await modelRow("loaded");
  expect(loaded).toContain("No providers available");
  expect(loaded).not.toContain("Reading the agent's models.");
  catalog.state = "loaded";
});

it("reads on a cold page load until the agent list arrives, never saying No providers available", async () => {
  await ensureClientSettingsHydrated();
  catalog.directory = "reading";
  catalog.state = "loaded";
  try {
    await using screen = await render(
      <RegistryProvider>
        <SettingsScopeProvider search={{}} onChange={() => {}}>
          <ProjectDefaultsSettings category="general" />
        </SettingsScopeProvider>
      </RegistryProvider>,
      { router: "/settings/threads" },
    );
    const row = [...screen.container.querySelectorAll('[data-slot="settings-row"]')].find(
      (element) => element.textContent?.startsWith("Model"),
    );
    expect(row?.textContent).toContain("Reading the agent's models.");
    expect(row?.textContent).not.toContain("No providers available");
    expect(row?.textContent).not.toContain("Could not read the agent's models.");
  } finally {
    catalog.directory = "loaded";
  }
});
