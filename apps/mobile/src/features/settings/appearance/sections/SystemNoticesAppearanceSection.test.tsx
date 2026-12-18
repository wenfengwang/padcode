import { RegistryContext } from "@effect/atom-react";
import type { SettingsPatch } from "@t3tools/padcode-api/contract/settings";
import { type Atom, AtomRegistry } from "effect/reactivity";
import { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { Slot, mocks } = vi.hoisted(() => ({
  Slot: ({ children }: { children?: ReactNode }) => children,
  mocks: {
    updateUserSettings: vi.fn<(patch: SettingsPatch) => Promise<boolean>>(),
    alert: vi.fn(),
  },
}));

vi.mock("react-native", () => ({ View: Slot }));
vi.mock("../../../../components/ui/AppText", () => ({ AppText: Slot }));
vi.mock("../../../../components/ui/Dialog", () => ({ alert: mocks.alert }));
vi.mock("../../components/SettingsSection", () => ({ SettingsSection: Slot }));
vi.mock("../../components/SettingsSwitchRow", () => ({
  SettingsSwitchRow: (props: {
    label: string;
    value: boolean;
    disabled?: boolean;
    onValueChange: (value: boolean) => void;
  }) => (
    <button
      role="switch"
      aria-label={props.label}
      aria-checked={props.value}
      disabled={props.disabled}
      onClick={() => props.onValueChange(!props.value)}
    />
  ),
}));
vi.mock("../../../../state/userSettings", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    updateUserSettings: mocks.updateUserSettings,
    userSettingsLoadedAtom: Atom.make(false),
    userRoutineNoticeSettingsAtom: Atom.make({
      showSandboxSleepWakeNotices: false,
      showSandboxRestartNotices: false,
      showRuntimeUpgradeNotices: false,
    }),
  };
});

import {
  userRoutineNoticeSettingsAtom,
  userSettingsLoadedAtom,
} from "../../../../state/userSettings";
import { SystemNoticesAppearanceSection } from "./SystemNoticesAppearanceSection";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  container = document.createElement("div");
  root = createRoot(container);
  mocks.updateUserSettings.mockReset();
  mocks.alert.mockReset();
});

afterEach(() => {
  act(() => root.unmount());
});

async function renderSection(loaded: boolean) {
  const registry = AtomRegistry.make();
  registry.set(userSettingsLoadedAtom as Atom.Writable<boolean>, loaded);
  await act(async () =>
    root.render(
      <RegistryContext value={registry}>
        <SystemNoticesAppearanceSection />
      </RegistryContext>,
    ),
  );
  return registry;
}

const toggle = (label: string) =>
  container.querySelector<HTMLButtonElement>(`[role="switch"][aria-label="${label}"]`)!;

it("starts with every routine notice hidden and saves each switch to its own user setting", async () => {
  mocks.updateUserSettings.mockResolvedValue(true);
  await renderSection(true);
  for (const label of ["Sandbox sleep and wake", "Sandbox restarts", "Runtime upgrades"]) {
    expect(toggle(label).getAttribute("aria-checked")).toBe("false");
  }

  await act(async () => toggle("Sandbox sleep and wake").click());
  await act(async () => toggle("Sandbox restarts").click());
  await act(async () => toggle("Runtime upgrades").click());
  expect(mocks.updateUserSettings.mock.calls).toEqual([
    [{ showSandboxSleepWakeNotices: true }],
    [{ showSandboxRestartNotices: true }],
    [{ showRuntimeUpgradeNotices: true }],
  ]);
  expect(mocks.alert).not.toHaveBeenCalled();
});

it("shows a switch as on once its setting is on", async () => {
  const registry = await renderSection(true);
  await act(async () =>
    registry.set(
      userRoutineNoticeSettingsAtom as Atom.Writable<{
        showSandboxSleepWakeNotices: boolean;
        showSandboxRestartNotices: boolean;
        showRuntimeUpgradeNotices: boolean;
      }>,
      {
        showSandboxSleepWakeNotices: false,
        showSandboxRestartNotices: true,
        showRuntimeUpgradeNotices: false,
      },
    ),
  );
  expect(toggle("Sandbox restarts").getAttribute("aria-checked")).toBe("true");
  expect(toggle("Sandbox sleep and wake").getAttribute("aria-checked")).toBe("false");
});

it("waits for the user's settings before it saves, and says when a save fails", async () => {
  await renderSection(false);
  expect(toggle("Sandbox restarts").disabled).toBe(true);

  mocks.updateUserSettings.mockResolvedValue(false);
  await renderSection(true);
  await act(async () => toggle("Sandbox restarts").click());
  expect(mocks.alert).toHaveBeenCalledWith("Setting not saved", "An error occurred.");
});
