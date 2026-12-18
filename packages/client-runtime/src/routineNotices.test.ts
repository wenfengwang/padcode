import { DateTime } from "effect";
import {
  type OrchestrationV2RoutineNotice,
  type OrchestrationV2TurnItem,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { DEFAULT_USER_SETTINGS } from "./userSettings.ts";
import { hiddenRoutineNotices, routineNoticeHidden } from "./routineNotices.ts";

const at = DateTime.makeUnsafe("2026-12-18T00:00:00.000Z");

function notice(
  id: string,
  level: "info" | "warning" | "error",
  routine?: OrchestrationV2RoutineNotice,
): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make(id),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 0,
    status: "completed",
    title: null,
    startedAt: at,
    completedAt: at,
    updatedAt: at,
    type: "system_notice",
    message: id,
    level,
    ...(routine === undefined ? {} : { routine }),
  };
}

const sleepWake = notice("slept", "info", "sandbox_sleep_wake");
const restart = notice("cold boot", "info", "sandbox_restart");
const upgrade = notice("runtime upgraded", "info", "runtime_upgrade");
const needsUser = [
  notice("daemon hung", "warning"),
  notice("lost", "error"),
  notice("recreated", "warning"),
  notice("rolled back", "warning"),
  notice("refused", "error"),
  notice("settings changed", "info"),
];

const shown = (settings: Parameters<typeof hiddenRoutineNotices>[0]) => {
  const hidden = hiddenRoutineNotices(settings);
  return [sleepWake, restart, upgrade, ...needsUser]
    .filter((item) => !routineNoticeHidden(item, hidden))
    .map((item) => (item.type === "system_notice" ? item.message : item.type));
};

describe("routine notices", () => {
  it("hides every routine kind by default and always shows the notices that need the user", () => {
    expect(shown(DEFAULT_USER_SETTINGS)).toEqual([
      "daemon hung",
      "lost",
      "recreated",
      "rolled back",
      "refused",
      "settings changed",
    ]);
  });

  it("shows each routine kind only while its own setting is on", () => {
    const off = {
      showSandboxSleepWakeNotices: false,
      showSandboxRestartNotices: false,
      showRuntimeUpgradeNotices: false,
    };
    const needsUserMessages = needsUser.map((item) =>
      item.type === "system_notice" ? item.message : item.type,
    );
    expect(shown({ ...off, showSandboxSleepWakeNotices: true })).toEqual([
      "slept",
      ...needsUserMessages,
    ]);
    expect(shown({ ...off, showSandboxRestartNotices: true })).toEqual([
      "cold boot",
      ...needsUserMessages,
    ]);
    expect(shown({ ...off, showRuntimeUpgradeNotices: true })).toEqual([
      "runtime upgraded",
      ...needsUserMessages,
    ]);
    expect(
      shown({
        showSandboxSleepWakeNotices: true,
        showSandboxRestartNotices: true,
        showRuntimeUpgradeNotices: true,
      }),
    ).toEqual(["slept", "cold boot", "runtime upgraded", ...needsUserMessages]);
  });

  it("gives equal settings the same set", () => {
    expect(hiddenRoutineNotices({ ...DEFAULT_USER_SETTINGS })).toBe(
      hiddenRoutineNotices(DEFAULT_USER_SETTINGS),
    );
  });
});
