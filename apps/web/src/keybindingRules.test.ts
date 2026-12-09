import type { KeybindingRule } from "@t3tools/contracts";
import { DEFAULT_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { describe, expect, it } from "vite-plus/test";

import { removeKeybindingRule, upsertKeybindingRule } from "./keybindingRules";

describe("upsertKeybindingRule", () => {
  it("adds a rule and replaces an equivalent spelling of the same rule", () => {
    const first = upsertKeybindingRule([], { key: "mod+shift+y", command: "chat.new" });
    expect(first.at(-1)).toEqual({ key: "mod+shift+y", command: "chat.new" });
    const again = upsertKeybindingRule(first, { key: "Mod+Shift+Y", command: "chat.new" });
    expect(again.filter((rule) => rule.command === "chat.new")).toHaveLength(
      first.filter((rule) => rule.command === "chat.new").length,
    );
  });

  it("replaces the target rule", () => {
    const custom: KeybindingRule[] = [{ key: "mod+shift+y", command: "chat.new" }];
    const next = upsertKeybindingRule(custom, {
      key: "mod+shift+u",
      command: "chat.new",
      replace: { key: "mod+shift+y", command: "chat.new" },
    });
    expect(next).toEqual([{ key: "mod+shift+u", command: "chat.new" }]);
  });

  it("keeps the other visible defaults of a command it first customizes", () => {
    const command = DEFAULT_KEYBINDINGS.find(
      (rule) => DEFAULT_KEYBINDINGS.filter((other) => other.command === rule.command).length > 1,
    )!.command;
    const defaults = DEFAULT_KEYBINDINGS.filter((rule) => rule.command === command);
    const replaced = defaults[0]!;
    const next = upsertKeybindingRule([], {
      key: "mod+shift+f12",
      command,
      replace: replaced,
    });
    expect(next.at(-1)).toEqual({ key: "mod+shift+f12", command });
    expect(next.slice(0, -1)).toEqual(defaults.slice(1));
  });
});

describe("removeKeybindingRule", () => {
  it("removes the rule in any spelling", () => {
    const custom: KeybindingRule[] = [
      { key: "mod+shift+y", command: "chat.new", when: "a && b" },
      { key: "mod+shift+u", command: "chat.new" },
    ];
    expect(
      removeKeybindingRule(custom, { key: "Mod+Shift+Y", command: "chat.new", when: "a&&b" }),
    ).toEqual([{ key: "mod+shift+u", command: "chat.new" }]);
  });
});
