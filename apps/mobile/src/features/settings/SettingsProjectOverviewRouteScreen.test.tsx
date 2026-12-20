import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { EnvironmentId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const AGENT = vi.hoisted(() => "agt_overview");
const removal = vi.hoisted(() => ({
  confirm: vi.fn<(options: { onConfirm: () => void }) => void>(),
  run: vi.fn(async () => ({ _tag: "Success" })),
}));

const Children = vi.hoisted(() => (props: { children?: ReactNode }) => props.children);

vi.mock("react-native", () => ({
  Platform: { OS: "ios" },
  View: (props: { children?: ReactNode }) => <div>{props.children}</div>,
  Pressable: (props: { accessibilityLabel?: string; children?: ReactNode }) => (
    <button aria-label={props.accessibilityLabel}>{props.children}</button>
  ),
}));
vi.mock("react-native-safe-area-context", () => ({ useSafeAreaInsets: () => ({ bottom: 0 }) }));
vi.mock("@react-navigation/native", () => ({ useNavigation: () => ({ isFocused: () => true }) }));
vi.mock("../../components/ui/ScreenScrollView", () => ({ ScreenScrollView: Children }));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
  AppTextInput: (props: { value: string }) => <input readOnly value={props.value} />,
}));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../components/ProjectFavicon", () => ({ ProjectFavicon: () => null }));
vi.mock("../../components/ui/Dialog", () => ({ alert: vi.fn(), confirm: removal.confirm }));
vi.mock("../../components/ui/ListActionRow", () => ({
  ListActionRow: (props: { label: string; disabled?: boolean; onPress: () => void }) => (
    <button disabled={props.disabled} onClick={props.onPress}>
      {props.label}
    </button>
  ),
}));
vi.mock("./components/SettingsScreen", () => ({ SettingsScreen: Children }));
vi.mock("./components/SettingsSection", () => ({
  SettingsSection: (props: { title: string; children?: ReactNode }) => (
    <section aria-label={props.title}>{props.children}</section>
  ),
}));
vi.mock("./components/SettingsSwitchRow", () => ({ SettingsSwitchRow: () => null }));
vi.mock("./components/SettingsEnvironmentFilterHeader", () => ({
  useSettingsEnvironmentMenu: () => ({}),
}));
vi.mock("./ProjectRepositoriesSection", () => ({
  ProjectRepositoriesSection: (props: { member: EnvironmentProject; title: string }) => (
    <section aria-label={`${props.title} of ${props.member.environmentId}`} />
  ),
}));
vi.mock("./settings-environment-filter", () => {
  const target = {
    environmentId: AGENT,
    label: "Agent",
    serverConfig: { environment: { capabilities: {} } },
  };
  const project = {
    environmentId: AGENT,
    id: "/home/user/workspace/api",
    title: "api",
    workspaceRoot: "/home/user/workspace/api",
    scripts: [],
  };
  return {
    useSettingsEnvironmentFilter: () => ({
      availableTargets: [target],
      selectedTargets: [target],
      projectGroups: [{ key: "api", members: [{ project }], pinned: false, archived: false }],
      selectedProjectKey: "api",
      selectProject: vi.fn(),
      getSelectedProjectKey: () => "api",
    }),
  };
});
vi.mock("./settings-navigation", () => ({ leaveSettingsPage: vi.fn() }));
vi.mock("../layout/workspace/workspace-selection-store", () => ({
  workspaceHasColumns: () => false,
}));
vi.mock("../layout/workspace/workspace-tab-navigation", () => ({ DEFAULT_SETTINGS_PAGE: "home" }));
vi.mock("../../state/projects", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    agentAddedProjectKeysAtom: Atom.make(new Set([`${AGENT}:/home/user/workspace/api`])),
    projectEnvironment: { update: "update", delete: "delete" },
  };
});
vi.mock("../../state/session", () => ({
  readEnvironmentScope: () => true,
  useEnvironmentScope: () => true,
  useEnvironmentsWithScope: (members: ReadonlyArray<{ environmentId: string }>) =>
    new Set(members.map((member) => member.environmentId)),
}));
vi.mock("../../state/use-atom-command", () => ({
  useAtomCommand: (command: string) => (command === "delete" ? removal.run : vi.fn()),
}));

import { SettingsProjectOverviewRouteScreen } from "./SettingsProjectOverviewRouteScreen";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
});

it("shows an agent workspace's repositories", async () => {
  await act(async () => root.render(<SettingsProjectOverviewRouteScreen />));
  expect(
    container.querySelector(`[aria-label="Repositories of ${EnvironmentId.make(AGENT)}"]`),
  ).not.toBeNull();
});

it("removes only the selected saved folder after confirmation", async () => {
  await act(async () => root.render(<SettingsProjectOverviewRouteScreen />));
  act(() =>
    container.querySelector<HTMLButtonElement>('section[aria-label="Danger"] button')!.click(),
  );
  expect(removal.run).not.toHaveBeenCalled();
  await act(async () => removal.confirm.mock.calls[0]![0].onConfirm());
  expect(removal.run).toHaveBeenCalledExactlyOnceWith({
    environmentId: AGENT,
    input: { projectId: "/home/user/workspace/api" },
  });
});
