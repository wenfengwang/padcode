import { Settings } from "@t3tools/padcode-api/contract/settings";
import * as Schema from "effect/Schema";
import { expect, it, vi } from "vite-plus/test";

import type { SettingsAt } from "../padcodeApi";

const DEFAULT_SETTINGS = Schema.decodeSync(Settings)({});

const api = vi.hoisted(() => ({ loads: [] as Array<(settings: SettingsAt) => void> }));
vi.mock(import("../padcodeApi"), async (original) => ({
  ...(await original()),
  fetchSettings: () =>
    new Promise<SettingsAt>((answer) => {
      api.loads.push(answer);
    }),
}));
vi.mock(import("../padcodeEvents"), () => ({
  subscribePadcodeEvents: (listener) => {
    listener.onLoad?.();
    return () => {};
  },
}));

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  __resetUserSettingsForTests,
  __setUserSettingsForTests,
  startUserSettingsSync,
  userKeybindingsAtom,
  whenUserSettingsLoaded,
} from "./userSettings";

it("resumes a caller waiting before the sync starts, after the sync restarts mid-load", async () => {
  __resetUserSettingsForTests();
  const waiting = whenUserSettingsLoaded();
  const stopFirst = startUserSettingsSync("user_1");
  stopFirst();
  const stopSecond = startUserSettingsSync("user_2");
  expect(api.loads).toHaveLength(2);

  api.loads[1]!({ settings: DEFAULT_SETTINGS, cursor: 1 });
  await waiting;
  stopSecond();
});

it("keeps the user's keybindings while other settings change", () => {
  __resetUserSettingsForTests();
  const unmount = appAtomRegistry.mount(userKeybindingsAtom);
  const before = appAtomRegistry.get(userKeybindingsAtom);
  __setUserSettingsForTests({ hideTaggedThreads: true });
  expect(appAtomRegistry.get(userKeybindingsAtom)).toBe(before);
  __setUserSettingsForTests({ keybindings: [{ key: "mod+shift+y", command: "chat.new" }] });
  expect(appAtomRegistry.get(userKeybindingsAtom)).not.toBe(before);
  unmount();
});
