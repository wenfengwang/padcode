import {
  type KeybindingRule,
  type KeybindingShortcut,
  type KeybindingWhenNode,
  MAX_KEYBINDINGS_COUNT,
  ResolvedKeybindingRule,
  type ServerRemoveKeybindingInput,
  type ServerUpsertKeybindingInput,
} from "@t3tools/contracts";
import {
  compileResolvedKeybindingRule,
  compileResolvedKeybindingsConfig,
  DEFAULT_KEYBINDINGS,
  mergeWithDefaultKeybindings,
  parseKeybindingShortcut,
  parseKeybindingWhenExpression,
} from "@t3tools/shared/keybindings";
import * as Schema from "effect/Schema";

const isSameResolvedKeybindingRule = Schema.toEquivalence(ResolvedKeybindingRule);

function encodeShortcut(shortcut: KeybindingShortcut): string | null {
  const modifiers: string[] = [];
  if (shortcut.modKey) modifiers.push("mod");
  if (shortcut.metaKey) modifiers.push("meta");
  if (shortcut.ctrlKey) modifiers.push("ctrl");
  if (shortcut.altKey) modifiers.push("alt");
  if (shortcut.shiftKey) modifiers.push("shift");
  if (!shortcut.key) return null;
  if (shortcut.key !== "+" && shortcut.key.includes("+")) return null;
  const key = shortcut.key === " " ? "space" : shortcut.key;
  return [...modifiers, key].join("+");
}

function encodeWhenAst(node: KeybindingWhenNode): string {
  switch (node.type) {
    case "identifier":
      return node.name;
    case "not":
      return `!(${encodeWhenAst(node.node)})`;
    case "and":
      return `(${encodeWhenAst(node.left)} && ${encodeWhenAst(node.right)})`;
    case "or":
      return `(${encodeWhenAst(node.left)} || ${encodeWhenAst(node.right)})`;
  }
}

function keybindingRuleIdentity(rule: KeybindingRule): string {
  const shortcut = parseKeybindingShortcut(rule.key);
  const key = (shortcut && encodeShortcut(shortcut)) ?? rule.key;
  if (rule.when === undefined) return JSON.stringify([rule.command, key, null]);
  const whenAst = parseKeybindingWhenExpression(rule.when);
  return JSON.stringify([rule.command, key, whenAst ? encodeWhenAst(whenAst) : rule.when]);
}

function isSameKeybindingRule(left: KeybindingRule, right: KeybindingRule): boolean {
  return keybindingRuleIdentity(left) === keybindingRuleIdentity(right);
}

function toRule(input: ServerRemoveKeybindingInput): KeybindingRule {
  return input.when === undefined
    ? { key: input.key, command: input.command }
    : { key: input.key, command: input.command, when: input.when };
}

/**
 * The user's custom keybindings after saving one rule. A first custom rule for a command keeps
 * the command's other visible defaults, because any custom rule hides all of its defaults.
 */
export function upsertKeybindingRule(
  custom: ReadonlyArray<KeybindingRule>,
  input: ServerUpsertKeybindingInput,
): ReadonlyArray<KeybindingRule> {
  const rule = toRule(input);
  const replaceTarget = input.replace ? toRule(input.replace) : null;
  let siblingDefaults: ReadonlyArray<KeybindingRule> = [];
  if (
    (!replaceTarget ||
      (replaceTarget.command === rule.command &&
        DEFAULT_KEYBINDINGS.some((entry) => isSameKeybindingRule(entry, replaceTarget)))) &&
    !custom.some((entry) => entry.command === rule.command) &&
    compileResolvedKeybindingRule(rule) !== null
  ) {
    const visibleBindings = mergeWithDefaultKeybindings(
      compileResolvedKeybindingsConfig(custom),
    ).filter((entry) => entry.command === rule.command);
    siblingDefaults = DEFAULT_KEYBINDINGS.filter((entry) => {
      if (
        entry.command !== rule.command ||
        (replaceTarget && isSameKeybindingRule(entry, replaceTarget)) ||
        isSameKeybindingRule(entry, rule)
      ) {
        return false;
      }
      const resolved = compileResolvedKeybindingRule(entry);
      return (
        resolved !== null &&
        visibleBindings.some((binding) => isSameResolvedKeybindingRule(binding, resolved))
      );
    });
  }
  const retained = custom.filter(
    (entry) =>
      (!replaceTarget || !isSameKeybindingRule(entry, replaceTarget)) &&
      !isSameKeybindingRule(entry, rule),
  );
  const availableSlots = MAX_KEYBINDINGS_COUNT - 1;
  if (siblingDefaults.length > 0 && retained.length + siblingDefaults.length > availableSlots) {
    throw new Error("Not enough room to save this shortcut and its inherited shortcuts.");
  }
  return [...siblingDefaults, ...retained.slice(-availableSlots), rule];
}

export function removeKeybindingRule(
  custom: ReadonlyArray<KeybindingRule>,
  input: ServerRemoveKeybindingInput,
): ReadonlyArray<KeybindingRule> {
  const target = toRule(input);
  return custom.filter((entry) => !isSameKeybindingRule(entry, target));
}
