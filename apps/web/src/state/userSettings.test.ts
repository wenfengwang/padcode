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

import {
  __resetUserSettingsForTests,
  startUserSettingsSync,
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
