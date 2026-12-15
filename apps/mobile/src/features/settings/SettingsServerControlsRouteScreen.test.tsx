import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import type { ReactNode } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { Children, mocks } = vi.hoisted(() => ({
  Children: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    branchNaming: { onChange: (_patch: ServerSettingsPatch) => {} },
    updateSettings: vi.fn(),
    updateUserSettings: vi.fn(),
    onMerge: true,
    afterDays: 7 as number | null,
    alert: vi.fn(),
    targets: [] as ReturnType<typeof environment>[],
    agents: new Set<EnvironmentId>(),
    readOnly: new Set<string>(),
    projectSelected: false,
    workspaceModes: new Map<string, "local" | "worktree">(),
    updateWorkspace: vi.fn(),
  },
}));

vi.mock("react-native", () => ({
  View: Children,
  Alert: { alert: mocks.alert },
  Pressable: ({
    children,
    disabled,
    onPress,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    disabled?: boolean;
    onPress: () => void;
    accessibilityLabel?: string;
  }) => (
    <button disabled={disabled} onClick={onPress} aria-label={accessibilityLabel}>
      {children}
    </button>
  ),
}));
vi.mock("@effect/atom-react", () => ({
  useAtomValue: (atom: unknown) =>
    atom === "user-on-merge"
      ? mocks.onMerge
      : atom === "user-after-days"
        ? mocks.afterDays
        : atom === "user-settings-loaded"
          ? true
          : AsyncResult.success({}),
  useAtomSet: () => () => {},
}));
vi.mock("../../state/userSettings", () => ({
  userAutoSettleOnMergeAtom: "user-on-merge",
  userAutoSettleAfterDaysAtom: "user-after-days",
  userSettingsLoadedAtom: "user-settings-loaded",
  updateUserSettings: mocks.updateUserSettings,
}));
vi.mock("../../components/ui/Dialog", () => ({ alert: mocks.alert }));
vi.mock("../../state/preferences", () => ({
  mobilePreferencesAtom: {},
  saveMobilePreferences: {},
}));
vi.mock("./components/AutoSettleDaysField", () => ({ AutoSettleDaysField: () => null }));
vi.mock("./components/IssueTrackerSection", () => ({ IssueTrackerSection: () => null }));
vi.mock("./components/SourceControlProvidersSection", () => ({
  SourceControlProvidersSection: () => null,
}));
vi.mock("./components/SourceControlSignInSection", () => ({
  AppSignInRow: () => null,
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({}) }));
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentsWithScope: () =>
    new Set(
      mocks.targets
        .map((target) => target.environmentId)
        .filter(
          (environmentId) =>
            !mocks.readOnly.has(environmentId) &&
            !mocks.agents.has(EnvironmentId.make(environmentId)),
        ),
    ),
}));
vi.mock("../../state/server", () => ({ serverEnvironment: { updateSettings: {} } }));
vi.mock("../../state/environments", () => ({ useEnvironments: () => ({ environments: [] }) }));
vi.mock("../../state/projects", () => ({
  agentProjectCommands: { updateWorkspace: "update-workspace" },
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: unknown) =>
    command === "update-workspace" ? mocks.updateWorkspace : mocks.updateSettings,
}));
vi.mock("../threads/thread-settings-options", () => ({
  compatibleRuntimeModeForChoices: (mode: unknown) => mode,
  runtimeModeChoicesForSupportedModes: () => [
    { mode: "full-access", label: "Full access", description: "No approvals." },
  ],
  withManagedRuntimeModeLimits: (choices: readonly unknown[]) => choices,
}));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({ AppText: Children }));
vi.mock("../../components/ui/Button", () => ({
  Button: ({
    label,
    disabled,
    onPress,
  }: {
    label: string;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({
    title: "Filter",
    icon: "line.3.horizontal.decrease.circle",
    items: [],
  }),
}));
vi.mock("./components/DatabaseStorageNotice", () => ({ DatabaseStorageNotice: () => null }));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: ({ trailing, children }: { trailing?: ReactNode; children?: ReactNode }) => (
    <>
      {trailing}
      {children}
    </>
  ),
}));
vi.mock("../../components/ui/ListChoiceRow", () => ({
  ListChoiceRow: ({
    label,
    selected,
    disabled,
    onPress,
  }: {
    label: string;
    selected?: boolean;
    disabled?: boolean;
    onPress: () => void;
  }) => (
    <button aria-pressed={selected === true} disabled={disabled} onClick={onPress}>
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: ({
    label,
    value,
    disabled,
    onValueChange,
  }: {
    label: string;
    value: boolean | null;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-checked={value ?? "mixed"}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
    >
      {label}
    </button>
  ),
}));
vi.mock("./components/SettingsRow", () => ({ SettingsRow: () => null }));
vi.mock("./components/BranchNamingSettings", () => ({
  BranchNamingSettings: (props: { onChange: (patch: ServerSettingsPatch) => void }) => {
    mocks.branchNaming.onChange = props.onChange;
    return null;
  },
}));
vi.mock("./settings-environment-filter", async () => {
  const { selectSettingsTargets } = await import("@t3tools/client-runtime/state/shared-settings");
  return {
    useSettingsEnvironmentFilter: () => {
      const { targets, t3 } = selectSettingsTargets(mocks.targets as never[], mocks.agents);
      return {
        selectedTargets: targets,
        t3: { selectedTargets: t3.targets },
        projectGroups: [
          {
            key: "project",
            label: "Project",
            members: mocks.targets.map((target) => ({
              project: {
                environmentId: target.environmentId,
                id: "project",
                defaultThreadEnvMode: mocks.workspaceModes.get(target.environmentId) ?? null,
              },
            })),
          },
        ],
        selectedProjectKey: mocks.projectSelected ? "project" : null,
      };
    },
  };
});

import {
  SettingsEnvironmentSourceControlRouteScreen,
  SettingsThreadsRouteScreen,
  SettingsWorktreesRouteScreen,
} from "./SettingsServerControlsRouteScreen";

function environment(environmentId: string, label: string) {
  return {
    environmentId,
    label,
    connection: { phase: "connected" },
    serverConfig: {
      settings: {
        ...DEFAULT_SERVER_SETTINGS,
        defaultAutoPull: false,
        sidebarAutoSettleOnMerge: false,
      },
      environment: {
        capabilities: { projectSettingsOverrides: true, threadAutoSettlement: true },
      },
    },
  };
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  container = document.createElement("div");
  root = createRoot(container);
  mocks.targets = [environment("local", "Local")];
  mocks.agents = new Set();
  mocks.projectSelected = false;
  mocks.workspaceModes = new Map();
  mocks.readOnly = new Set();
  mocks.updateWorkspace.mockReset();
  mocks.updateWorkspace.mockResolvedValue(AsyncResult.success(undefined));
  mocks.alert.mockReset();
  mocks.updateSettings.mockReset();
  mocks.updateSettings.mockResolvedValue(AsyncResult.success(undefined));
  mocks.updateUserSettings.mockReset();
  mocks.updateUserSettings.mockResolvedValue(true);
  mocks.onMerge = true;
  mocks.afterDays = 7;
});

afterEach(() => {
  act(() => root.unmount());
});

describe("SettingsServerControlsRouteScreen", () => {
  it("sends a draft saved during a pending write once that write settles", async () => {
    const pending = Promise.withResolvers<AsyncResult.Success<void>>();
    mocks.updateSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsWorktreesRouteScreen />));

    act(() => mocks.branchNaming.onChange({ branchNamingMode: "custom" }));
    act(() => mocks.branchNaming.onChange({ branchNameInstructions: "Use issue IDs." }));
    expect(mocks.updateSettings).toHaveBeenCalledOnce();

    await act(async () => pending.resolve(AsyncResult.success(undefined)));

    expect(mocks.updateSettings).toHaveBeenCalledTimes(2);
    expect(mocks.updateSettings).toHaveBeenLastCalledWith({
      environmentId: "local",
      input: {
        patch: { branchNamingMode: "custom", branchNameInstructions: "Use issue IDs." },
      },
    });
  });

  const toggle = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>('[role="switch"]')].find(
      (button) => button.textContent === label,
    )!;

  it("shows and saves the auto-settle rules as Padcode user settings with no environment", async () => {
    mocks.targets = [];
    const pending = Promise.withResolvers<boolean>();
    mocks.updateUserSettings.mockReturnValueOnce(pending.promise);
    act(() => root.render(<SettingsThreadsRouteScreen />));

    act(() => toggle("Auto-settle merged threads").click());
    expect(mocks.updateUserSettings).toHaveBeenCalledExactlyOnceWith({
      sidebarAutoSettleOnMerge: false,
    });
    expect(toggle("Auto-settle inactive threads").disabled).toBe(true);
    await act(async () => pending.resolve(true));

    act(() => toggle("Auto-settle inactive threads").click());
    expect(mocks.updateUserSettings).toHaveBeenLastCalledWith({ sidebarAutoSettleAfterDays: null });
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });

  it("says when an auto-settle rule could not be saved", async () => {
    mocks.updateUserSettings.mockResolvedValueOnce(false);
    act(() => root.render(<SettingsThreadsRouteScreen />));
    await act(async () => toggle("Auto-settle merged threads").click());
    expect(mocks.alert).toHaveBeenCalledWith("Setting not saved", "An error occurred.");
  });

  const button = (label: string) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find(
      (element) => element.textContent === label,
    )!;

  it("keeps Worktrees rows inert with a notice when only an agent is selected", () => {
    mocks.targets = [environment("agent", "Agent")];
    mocks.agents = new Set([EnvironmentId.make("agent")]);
    act(() => root.render(<SettingsWorktreesRouteScreen />));
    expect(container.textContent).toContain("Agents don't use these settings.");
    expect(toggle("Start from remote").disabled).toBe(true);
  });

  it("saves source control rows to the T3 environments only", () => {
    mocks.targets = [environment("local", "Local"), environment("agent", "Agent")];
    mocks.agents = new Set([EnvironmentId.make("agent")]);
    act(() => root.render(<SettingsEnvironmentSourceControlRouteScreen />));
    act(() => toggle("Clone into host folders").click());
    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "local",
      input: { patch: { ghqCloneLayout: !DEFAULT_SERVER_SETTINGS.ghqCloneLayout } },
    });
  });

  it("keeps the settings Padcode does not keep inert and without a value, even for a T3 server", () => {
    mocks.targets = [environment("local", "Local")];
    act(() => root.render(<SettingsThreadsRouteScreen />));
    expect(button("Full access").disabled).toBe(true);
    expect(button("Full access").getAttribute("aria-pressed")).toBe("false");

    act(() => root.render(<SettingsEnvironmentSourceControlRouteScreen />));
    for (const label of ["Remove agent credits when merging", "Automatically pull"]) {
      expect(toggle(label).disabled).toBe(true);
      expect(toggle(label).getAttribute("aria-checked")).toBe("mixed");
    }
    act(() => toggle("Automatically pull").click());
    act(() => button("Full access")?.click());
    expect(mocks.updateSettings).not.toHaveBeenCalled();
  });

  it("keeps source control rows inert with a notice when only an agent is selected", () => {
    mocks.targets = [environment("agent", "Agent")];
    mocks.agents = new Set([EnvironmentId.make("agent")]);
    act(() => root.render(<SettingsEnvironmentSourceControlRouteScreen />));
    expect(container.textContent).toContain("Agents don't use these settings.");
    for (const label of [
      "Remove agent credits when merging",
      "Automatically pull",
      "Clone into host folders",
    ]) {
      expect(toggle(label).disabled).toBe(true);
    }
  });

  it("compares and saves Threads rows on the T3 environments only", () => {
    const agent = environment("agent", "Agent");
    agent.serverConfig.settings = { ...agent.serverConfig.settings, responseStreamingMode: "live" };
    mocks.targets = [environment("local", "Local"), agent];
    mocks.agents = new Set([EnvironmentId.make("agent")]);
    act(() => root.render(<SettingsThreadsRouteScreen />));
    expect(container.textContent).not.toContain("Mixed");
    act(() => button("As it arrives").click());
    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "local",
      input: { patch: { responseStreamingMode: "live" } },
    });
  });

  it("keeps Threads rows inert for an agent, but its auto-settle rules editable", () => {
    mocks.targets = [environment("agent", "Agent")];
    mocks.agents = new Set([EnvironmentId.make("agent")]);
    act(() => root.render(<SettingsThreadsRouteScreen />));
    expect(container.textContent).toContain(
      "For agents, only Default workspace applies, set for each agent workspace. The other settings on this page are for connected environments.",
    );
    expect(container.textContent).not.toContain("Agents don't use these settings.");
    expect(button("As it arrives").disabled).toBe(true);
    expect(toggle("Auto-settle merged threads").disabled).toBe(false);
  });

  it("shows no value and no Mixed on rows agents don't use when only agents are selected", () => {
    const agent = environment("agent", "Agent");
    agent.serverConfig.settings = { ...agent.serverConfig.settings, responseStreamingMode: "live" };
    mocks.targets = [agent, environment("agent_2", "Agent 2")];
    mocks.agents = new Set([EnvironmentId.make("agent"), EnvironmentId.make("agent_2")]);
    act(() => root.render(<SettingsThreadsRouteScreen />));
    expect(container.textContent).not.toContain("Mixed");
    for (const label of ["As it arrives", "Current checkout", "New worktree"]) {
      expect(button(label).getAttribute("aria-pressed")).toBe("false");
      expect(button(label).disabled).toBe(true);
    }
    expect(toggle("Resume after usage limits").getAttribute("aria-checked")).toBe("mixed");
    expect(toggle("Resume after usage limits").disabled).toBe(true);
  });

  it("compares and saves the usage-limit rows on the T3 environments only", () => {
    const agent = environment("agent", "Agent");
    agent.serverConfig.settings = {
      ...agent.serverConfig.settings,
      autoResumeLimitedThreads: !DEFAULT_SERVER_SETTINGS.autoResumeLimitedThreads,
      sidebarAutoSettleOnMerge: true,
    };
    mocks.targets = [environment("local", "Local"), agent];
    mocks.agents = new Set([EnvironmentId.make("agent")]);
    act(() => root.render(<SettingsThreadsRouteScreen />));
    expect(container.textContent).not.toContain("Auto-settle defaults differ");
    const resume = toggle("Resume after usage limits");
    expect(resume.getAttribute("aria-checked")).toBe(
      String(DEFAULT_SERVER_SETTINGS.autoResumeLimitedThreads),
    );
    act(() => resume.click());
    expect(mocks.updateSettings).toHaveBeenCalledExactlyOnceWith({
      environmentId: "local",
      input: {
        patch: { autoResumeLimitedThreads: !DEFAULT_SERVER_SETTINGS.autoResumeLimitedThreads },
      },
    });
  });

  it("shows and saves an agent workspace's own new-thread workspace, as web does", () => {
    mocks.targets = [environment("agent", "Agent")];
    mocks.agents = new Set([EnvironmentId.make("agent")]);
    mocks.projectSelected = true;
    mocks.workspaceModes = new Map([["agent", "worktree"]]);
    act(() => root.render(<SettingsThreadsRouteScreen />));
    expect(button("New worktree").getAttribute("aria-pressed")).toBe("true");
    expect(button("Current checkout").disabled).toBe(false);
    act(() => button("Current checkout").click());
    expect(mocks.updateWorkspace).toHaveBeenCalledExactlyOnceWith({
      environmentId: "agent",
      input: { projectId: "project", defaultThreadEnvMode: "local" },
    });
    expect(mocks.updateSettings).not.toHaveBeenCalled();
    expect(button("As it arrives").disabled).toBe(true);
  });

  it("clears an agent workspace's own new-thread workspace with Use defaults", async () => {
    mocks.targets = [environment("agent", "Agent")];
    mocks.agents = new Set([EnvironmentId.make("agent")]);
    mocks.projectSelected = true;
    act(() => root.render(<SettingsThreadsRouteScreen />));
    expect(button("Use defaults")).toBeUndefined();
    expect(container.textContent).not.toContain("Inherit");

    mocks.workspaceModes = new Map([["agent", "worktree"]]);
    act(() => root.render(<SettingsThreadsRouteScreen key="set" />));
    await act(async () => button("Use defaults").click());
    expect(mocks.updateWorkspace).toHaveBeenCalledExactlyOnceWith({
      environmentId: "agent",
      input: { projectId: "project", defaultThreadEnvMode: null },
    });
    expect(mocks.updateSettings).not.toHaveBeenCalled();

    act(() => root.render(<SettingsWorktreesRouteScreen />));
    expect(button("Use defaults")).toBeUndefined();
  });
});
