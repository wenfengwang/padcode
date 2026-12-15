import { expect, it } from "vite-plus/test";

import { __resetUserSettingsForTests, __setUserSettingsForTests } from "../state/userSettings";
import { resolveSnoozePresets } from "./Sidebar.snooze";

it("offers the user's own snooze presets", () => {
  __resetUserSettingsForTests();
  __setUserSettingsForTests({ snoozePresets: [{ kind: "after", minutes: 45 }] });

  const presets = resolveSnoozePresets(new Date("2026-12-15T10:00:00.000Z"), "24-hour");

  expect(presets.map((preset) => preset.id)).toEqual(["after:45", "indefinite"]);
});
