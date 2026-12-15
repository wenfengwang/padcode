import {
  MAX_SCRIPT_ID_LENGTH,
  SCRIPT_RUN_COMMAND_PATTERN,
  type KeybindingCommand,
  type KeybindingRule,
  type ProjectId,
  type ProjectScript,
  type ServerSettings,
} from "@t3tools/contracts";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import * as Schema from "effect/Schema";

import { upsertKeybindingRule } from "./keybindingRules";
import { decodeProjectScriptKeybindingRule } from "./lib/projectScriptKeybindings";
const isScriptRunCommand = Schema.is(SCRIPT_RUN_COMMAND_PATTERN);

export interface ProjectScriptInput {
  readonly name: ProjectScript["name"];
  readonly command: ProjectScript["command"];
  readonly icon: ProjectScript["icon"];
  readonly runOnWorktreeCreate: ProjectScript["runOnWorktreeCreate"];
  readonly waitForSetup: boolean;
  readonly runOnSettle: boolean;
  readonly stopOnSettle?: boolean;
  readonly previewUrl: Exclude<ProjectScript["previewUrl"], undefined> | null;
  readonly autoOpenPreview: boolean;
}

export function buildProjectScript(id: string, input: ProjectScriptInput): ProjectScript {
  return {
    id,
    name: input.name,
    command: input.command,
    icon: input.icon,
    runOnWorktreeCreate: input.runOnWorktreeCreate,
    ...(input.runOnWorktreeCreate && input.waitForSetup ? { async: false } : {}),
    ...(input.runOnSettle ? { runOnSettle: true } : {}),
    ...(input.stopOnSettle ? { stopOnSettle: true } : {}),
    ...(input.previewUrl === null
      ? {}
      : {
          previewUrl: input.previewUrl,
          autoOpenPreview: input.autoOpenPreview,
        }),
  };
}

export function releaseClaimedRoles(
  script: ProjectScript,
  saved: ProjectScriptInput,
): ProjectScript {
  const releaseSetup = saved.runOnWorktreeCreate && script.runOnWorktreeCreate;
  const releaseSettle = saved.runOnSettle && script.runOnSettle === true;
  if (!releaseSetup && !releaseSettle) return script;
  return {
    ...script,
    ...(releaseSetup ? { runOnWorktreeCreate: false } : {}),
    ...(releaseSettle ? { runOnSettle: false } : {}),
  };
}

function normalizeScriptId(value: string): string {
  const cleaned = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (cleaned.length === 0) {
    return "script";
  }
  if (cleaned.length <= MAX_SCRIPT_ID_LENGTH) {
    return cleaned;
  }
  return cleaned.slice(0, MAX_SCRIPT_ID_LENGTH).replace(/-+$/g, "") || "script";
}

export function commandForProjectScript(scriptId: string): KeybindingCommand | null {
  const command = `script.${scriptId}.run`;
  return isScriptRunCommand(command) ? command : null;
}

export function projectScriptIdFromCommand(command: string): string | null {
  const trimmed = command.trim();
  if (!isScriptRunCommand(trimmed)) {
    return null;
  }
  const [prefix, , suffix] = SCRIPT_RUN_COMMAND_PATTERN.parts;
  return trimmed.slice(prefix.literal.length, -suffix.literal.length);
}

/** Shortcuts are keyed by script id per environment, so new ids must avoid every project's. */
export function projectScriptIdsInEnvironment(
  settings: ServerSettings,
  environmentProjects: ReadonlyArray<{ id: ProjectId; scripts: readonly ProjectScript[] }>,
): string[] {
  return [
    ...settings.defaultProjectScripts,
    ...Object.values(settings.projectSettingsOverrides).flatMap(
      (entry) => entry.defaultProjectScripts ?? [],
    ),
    ...environmentProjects.flatMap((project) => resolveProjectScripts(settings, project)),
  ].map((script) => script.id);
}

export function nextProjectScriptId(name: string, existingIds: Iterable<string>): string {
  const taken = new Set(Array.from(existingIds));
  const baseId = normalizeScriptId(name);
  if (!taken.has(baseId)) return baseId;

  let suffix = 2;
  while (suffix < 10_000) {
    const candidate = `${baseId}-${suffix}`;
    const safeCandidate =
      candidate.length <= MAX_SCRIPT_ID_LENGTH
        ? candidate
        : `${baseId.slice(0, Math.max(1, MAX_SCRIPT_ID_LENGTH - String(suffix).length - 1))}-${suffix}`;
    if (!taken.has(safeCandidate)) {
      return safeCandidate;
    }
    suffix += 1;
  }

  return `${baseId}-${Date.now()}`.slice(0, MAX_SCRIPT_ID_LENGTH);
}

export function primaryProjectScript(scripts: ReadonlyArray<ProjectScript>): ProjectScript | null {
  const regular = scripts.find((script) => !script.runOnWorktreeCreate && !script.runOnSettle);
  return regular ?? scripts.find((script) => !script.runOnSettle) ?? null;
}

/** One change to a workspace's actions. A saved action's `keybinding` is its new shortcut; omitted keeps it. */
export type WorkspaceScriptChange =
  | {
      readonly type: "save";
      readonly scriptId: string;
      readonly input: ProjectScriptInput & { readonly keybinding?: string | null };
      /** A new action, or a retried creation, may be missing from the list. */
      readonly creating: boolean;
    }
  | { readonly type: "delete"; readonly scriptId: string };

/** An action that claims neither the worktree-creation role nor the settle roles. */
export function withoutScriptRoles<I extends ProjectScriptInput>(input: I): I {
  return {
    ...input,
    runOnWorktreeCreate: false,
    waitForSetup: false,
    runOnSettle: false,
    stopOnSettle: false,
  };
}

/** A workspace's actions after one change; null when the action to edit is gone. */
export function nextWorkspaceScripts(
  current: ReadonlyArray<ProjectScript>,
  change: WorkspaceScriptChange,
): ReadonlyArray<ProjectScript> | null {
  if (change.type === "delete") return current.filter((script) => script.id !== change.scriptId);
  const exists = current.some((script) => script.id === change.scriptId);
  if (!exists && !change.creating) return null;
  const saved = buildProjectScript(change.scriptId, change.input);
  const updated = current.map((script) =>
    script.id === change.scriptId ? saved : releaseClaimedRoles(script, change.input),
  );
  return exists ? updated : [...updated, saved];
}

/**
 * The user's custom keybindings after one change to a workspace's actions, or null when they stay.
 * Actions share a shortcut by id, so deleting an action another workspace still has keeps it.
 */
export function nextScriptKeybindings(
  custom: ReadonlyArray<KeybindingRule>,
  change: WorkspaceScriptChange,
  usedElsewhere: boolean,
): ReadonlyArray<KeybindingRule> | null {
  const shortcut =
    change.type === "delete" ? (usedElsewhere ? undefined : null) : change.input.keybinding;
  const command = commandForProjectScript(change.scriptId);
  if (shortcut === undefined || command === null) return null;
  const rule = decodeProjectScriptKeybindingRule({ keybinding: shortcut, command });
  const kept = custom.filter((entry) => entry.command !== command || entry.when !== undefined);
  const next = rule === null ? kept : upsertKeybindingRule(kept, rule);
  return JSON.stringify(next) === JSON.stringify(custom) ? null : next;
}
