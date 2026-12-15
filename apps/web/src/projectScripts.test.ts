import { shortcutLabelForCommand } from "./keybindings";
import { describe, expect, it } from "vite-plus/test";
import { type KeybindingRule, ProjectId, type ProjectScript } from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { settleProjectScript, setupProjectScript } from "@t3tools/shared/projectScripts";

import {
  commandForProjectScript,
  nextProjectScriptId,
  nextScriptKeybindings,
  nextWorkspaceScripts,
  primaryProjectScript,
  withoutScriptRoles,
  projectScriptIdsInEnvironment,
  releaseClaimedRoles,
} from "./projectScripts";

describe("projectScripts helpers", () => {
  it.each(["install-javascript-dependencies", "A", "a.b", "a b", "-a", "", "a".repeat(25)])(
    "omits the shortcut for legacy script ID %j without crashing script menus",
    (id) => {
      const commands = ["lint", id, "test"].map(commandForProjectScript);
      expect(commands).toEqual(["script.lint.run", null, "script.test.run"]);
      expect(commands.map((command) => shortcutLabelForCommand([], command))).toEqual([
        null,
        null,
        null,
      ]);
    },
  );

  it("slugifies and dedupes project script ids", () => {
    expect(nextProjectScriptId("Run Tests", [])).toBe("run-tests");
    expect(nextProjectScriptId("Run Tests", ["run-tests"])).toBe("run-tests-2");
    expect(nextProjectScriptId("!!!", [])).toBe("script");
  });

  it("avoids script ids another project in the environment uses", () => {
    const script = (id: string) => ({
      id,
      name: id,
      command: id,
      icon: "test" as const,
      runOnWorktreeCreate: false,
    });
    const settings = {
      ...DEFAULT_UNIFIED_SETTINGS,
      projectSettingsFolded: false,
      defaultProjectScripts: [script("lint")],
      projectSettingsOverrides: {
        [ProjectId.make("a")]: { defaultProjectScripts: [script("test")] },
      },
    };
    const ids = projectScriptIdsInEnvironment(settings, [
      { id: ProjectId.make("b"), scripts: [script("build")] },
    ]);
    expect(new Set(ids)).toEqual(new Set(["lint", "test", "build"]));
    expect(nextProjectScriptId("Test", ids)).toBe("test-2");
  });

  it("resolves primary, setup, and settle scripts", () => {
    const scripts = [
      {
        id: "setup",
        name: "Setup",
        command: "bun install",
        icon: "configure" as const,
        runOnWorktreeCreate: true,
      },
      {
        id: "clean",
        name: "Clean",
        command: "cargo clean",
        icon: "build" as const,
        runOnWorktreeCreate: false,
        runOnSettle: true,
      },
      {
        id: "test",
        name: "Test",
        command: "bun test",
        icon: "test" as const,
        runOnWorktreeCreate: false,
      },
    ];

    expect(primaryProjectScript(scripts)?.id).toBe("test");
    expect(setupProjectScript(scripts)?.id).toBe("setup");
    expect(settleProjectScript(scripts)?.id).toBe("clean");
    expect(primaryProjectScript(scripts.filter((script) => script.id === "clean"))).toBeNull();
  });

  it("moves the setup and settle roles to the script that claims them", () => {
    const input = {
      name: "Next",
      command: "true",
      icon: "play",
      waitForSetup: false,
      previewUrl: null,
      autoOpenPreview: false,
    } as const;
    const holder = {
      id: "holder",
      name: "Holder",
      command: "true",
      icon: "play" as const,
      runOnWorktreeCreate: true,
      runOnSettle: true,
    };

    expect(
      releaseClaimedRoles(holder, { ...input, runOnWorktreeCreate: false, runOnSettle: true }),
    ).toMatchObject({ runOnWorktreeCreate: true, runOnSettle: false });
    expect(
      releaseClaimedRoles(holder, { ...input, runOnWorktreeCreate: true, runOnSettle: false }),
    ).toMatchObject({ runOnWorktreeCreate: false, runOnSettle: true });
    expect(
      releaseClaimedRoles(holder, { ...input, runOnWorktreeCreate: false, runOnSettle: false }),
    ).toBe(holder);
  });
});

describe("workspace script changes", () => {
  const input = {
    name: "Test",
    command: "vp test",
    icon: "test",
    runOnWorktreeCreate: false,
    waitForSetup: false,
    runOnSettle: false,
    previewUrl: null,
    autoOpenPreview: false,
  } as const;
  const lint: ProjectScript = {
    id: "lint",
    name: "Lint",
    command: "vp lint",
    icon: "lint",
    runOnWorktreeCreate: false,
    runOnSettle: true,
  };

  it("appends a new action, edits one in place and deletes one", () => {
    const added = nextWorkspaceScripts([lint], {
      type: "save",
      scriptId: "test",
      input,
      creating: true,
    });
    expect(added).toEqual([
      lint,
      { id: "test", name: "Test", command: "vp test", icon: "test", runOnWorktreeCreate: false },
    ]);
    expect(
      nextWorkspaceScripts(added!, {
        type: "save",
        scriptId: "lint",
        input: { ...input, name: "Lint all" },
        creating: false,
      })?.map((script) => script.name),
    ).toEqual(["Lint all", "Test"]);
    expect(nextWorkspaceScripts(added!, { type: "delete", scriptId: "lint" })).toEqual([added![1]]);
  });

  it("moves a claimed role to the saved action, and refuses to edit an action that is gone", () => {
    expect(
      nextWorkspaceScripts([lint], {
        type: "save",
        scriptId: "test",
        input: { ...input, runOnSettle: true },
        creating: true,
      })?.map((script) => [script.id, script.runOnSettle ?? false]),
    ).toEqual([
      ["lint", false],
      ["test", true],
    ]);
    expect(
      nextWorkspaceScripts([lint], { type: "save", scriptId: "test", input, creating: false }),
    ).toBeNull();
  });

  it("saves an action without roles, leaving the roles other actions hold", () => {
    const saved = nextWorkspaceScripts([lint], {
      type: "save",
      scriptId: "test",
      input: withoutScriptRoles({
        ...input,
        runOnWorktreeCreate: true,
        waitForSetup: true,
        runOnSettle: true,
        stopOnSettle: true,
      }),
      creating: true,
    });
    expect(saved).toEqual([
      lint,
      { id: "test", name: "Test", command: "vp test", icon: "test", runOnWorktreeCreate: false },
    ]);
    expect(primaryProjectScript(saved!)?.id).toBe("test");
  });

  const custom: ReadonlyArray<KeybindingRule> = [
    { key: "mod+shift+y", command: "chat.new" },
    { key: "mod+shift+t", command: "script.test.run" },
    { key: "mod+alt+t", command: "script.test.run", when: "terminalFocus" },
  ];
  const save = (keybinding?: string | null) =>
    ({
      type: "save",
      scriptId: "test",
      input: keybinding === undefined ? input : { ...input, keybinding },
      creating: false,
    }) as const;

  it("binds, rebinds and clears an action's shortcut in the user's keybindings", () => {
    expect(nextScriptKeybindings([], save("mod+shift+t"), false)).toEqual([
      { key: "mod+shift+t", command: "script.test.run" },
    ]);
    expect(nextScriptKeybindings(custom, save("mod+shift+u"), false)).toEqual([
      custom[0],
      custom[2],
      { key: "mod+shift+u", command: "script.test.run" },
    ]);
    expect(nextScriptKeybindings(custom, save(null), false)).toEqual([custom[0], custom[2]]);
    expect(nextScriptKeybindings(custom, save(), false)).toBeNull();
    expect(nextScriptKeybindings([custom[1]!], save("mod+shift+t"), false)).toBeNull();
  });

  it("keeps a deleted action's shortcut while another workspace still has the action", () => {
    const remove = { type: "delete", scriptId: "test" } as const;
    expect(nextScriptKeybindings(custom, remove, true)).toBeNull();
    expect(nextScriptKeybindings(custom, remove, false)).toEqual([custom[0], custom[2]]);
    expect(nextScriptKeybindings([custom[0]!], remove, false)).toBeNull();
  });
});
