import { AsyncResult, Atom } from "effect/reactivity";
import {
  DEFAULT_UNIFIED_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  type ServerProvider,
  type UnifiedSettings,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ScheduledTasksSettings } from "./ScheduledTasksSettings";

const environmentId = EnvironmentId.make("laptop");
const projectId = ProjectId.make("project");

const state = vi.hoisted(() => ({
  connected: true,
  secondary: false,
  t3: false,
  providers: null as unknown as Atom.Writable<ReadonlyArray<ServerProvider>>,
  settings: null as unknown as UnifiedSettings,
}));
const secondaryId = EnvironmentId.make("secondary");

function setup() {
  state.connected = true;
  state.secondary = false;
  state.t3 = false;
  state.providers = Atom.make<ReadonlyArray<ServerProvider>>([]);
  state.settings = {
    ...DEFAULT_UNIFIED_SETTINGS,
    providerInstances: {
      [ProviderInstanceId.make("codex")]: { driver: ProviderDriverKind.make("codex") },
    },
  };
}

function secondaryEnvironment() {
  return { ...environment(), environmentId: secondaryId, label: "Secondary" };
}

vi.mock(import("../../state/session"), async (original) => ({
  ...(await original()),
  readEnvironmentScope: () => true,
}));

function environment() {
  return {
    environmentId,
    label: "Laptop",
    entry: { target: { _tag: "PrimaryConnectionTarget" } },
    connection: { phase: state.connected ? "connected" : "disconnected" },
    serverConfig: state.connected
      ? { environment: { platform: "linux", capabilities: { oneTimeSchedules: true } } }
      : null,
  };
}

vi.mock(import("./SettingsScopeContext"), async (original) => {
  const scope = () => {
    const entry = environment();
    const environments = state.secondary ? [entry, secondaryEnvironment()] : [entry];
    const connectedEnvironments = state.connected ? environments : [];
    const isAgent = (candidate: { environmentId: EnvironmentId }) =>
      !state.t3 || candidate.environmentId !== environmentId;
    return {
      scope: { kind: "all", label: "All", members: [], environmentIds: [environmentId] },
      environments,
      connectedEnvironments,
      environment: entry,
      agents: {
        environments: environments.filter(isAgent),
        connectedEnvironments: connectedEnvironments.filter(isAgent),
        environment: isAgent(entry) ? entry : (connectedEnvironments.find(isAgent) ?? null),
      },
      target: null,
      targets: [],
    };
  };
  return {
    ...(await original()),
    useSettingsScope: scope as never,
  };
});
vi.mock(import("../../state/scheduledTasks"), async (original) => ({
  ...(await original()),
  scheduledTasksAtom: (() => Atom.make(AsyncResult.success({ tasks: [] }))) as never,
}));
vi.mock(import("../../state/server"), async (original) => {
  const actual = await original();

  return {
    ...actual,
    serverEnvironment: {
      ...actual.serverEnvironment,
      providersValueAtom: (() => state.providers) as never,
    },
  };
});
vi.mock(import("../../state/environments"), async (original) => ({
  ...(await original()),
  useEnvironment: ((id: EnvironmentId) =>
    id === secondaryId ? secondaryEnvironment() : environment()) as never,
}));
vi.mock(import("../../state/entities"), async (original) => ({
  ...(await original()),
  useProjects: (() => [{ id: projectId, environmentId, title: "Project" }]) as never,
}));
vi.mock(import("../../hooks/useSettings"), async (original) => ({
  ...(await original()),
  useEnvironmentSettings: (() => state.settings) as never,
}));

describe("ScheduledTasksSettings", () => {
  it("shows an empty task list", async () => {
    setup();
    await using screen = await render(<ScheduledTasksSettings />);
    await expect.element(screen.getByText("No scheduled tasks")).toBeVisible();
  });

  it("keeps the representative as the creation target", async () => {
    setup();
    state.secondary = true;
    await using screen = await render(<ScheduledTasksSettings />);
    await screen.getByRole("button", { name: "New task" }).click();
    await expect.element(page.getByLabelText("Runs on")).toHaveTextContent("Laptop");
  });

  it("keeps the empty state and offers no task creation when only a T3 environment is selected", async () => {
    setup();
    state.t3 = true;
    await using screen = await render(<ScheduledTasksSettings />);
    await expect.element(screen.getByText("No servers available")).toBeVisible();
    await expect
      .element(screen.getByText("Create a server in Settings → Servers to manage scheduled tasks."))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "New task" })).toBeDisabled();
  });

  it("disables creation without a connected target", async () => {
    setup();
    state.connected = false;
    await using screen = await render(<ScheduledTasksSettings />);
    await expect.element(screen.getByRole("button", { name: "New task" })).toBeDisabled();
  });

  it("keeps webhook and worktree runs in the form but not selectable for an agent", async () => {
    setup();
    await using _screen = await render(<ScheduledTasksSettings />);
    await userEvent.click(page.getByRole("button", { name: "New task" }));
    const dialog = page.getByRole("dialog");
    await expect.element(dialog.getByRole("button", { name: "On webhook" })).toBeDisabled();
    await expect.element(dialog.getByText("Padcode does not run webhook tasks yet.")).toBeVisible();
    await expect
      .element(dialog.getByLabelText("Checkout"))
      .toHaveTextContent("Use the workspace checkout");
  });

  it("keeps a new task's draft when the user clicks outside the editor", async () => {
    setup();
    await using _screen = await render(<ScheduledTasksSettings />);
    await userEvent.click(page.getByRole("button", { name: "New task" }));
    const dialog = page.getByRole("dialog");
    const name = dialog.getByRole("textbox", { name: "Name" });
    await userEvent.fill(name, "My draft");

    await userEvent.click(document.body, { position: { x: 1, y: 1 } });

    await expect.element(dialog).toHaveAttribute("data-open");
    await expect.element(name).toHaveValue("My draft");
  });
});
