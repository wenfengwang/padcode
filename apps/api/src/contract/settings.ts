import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { SpeechCustomWords, SpeechLanguage } from "./voice.ts";

const defaulted = <S extends Schema.Top>(schema: S, value: S["Encoded"]) =>
  schema.pipe(Schema.withDecodingDefault(Effect.succeed(value)));

const intBetween = (minimum: number, maximum: number) =>
  Schema.Int.check(Schema.isBetween({ minimum, maximum }));

const FontFamily = Schema.String.check(Schema.isMaxLength(200));

const PullRequestMergeMethod = Schema.Literals(["merge", "squash", "rebase", "fast-forward"]);

const SnoozePreset = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("after"),
    minutes: intBetween(1, 30 * 24 * 60),
  }),
  Schema.Struct({
    kind: Schema.Literal("at"),
    day: Schema.Literals([
      "today",
      "tomorrow",
      "monday",
      "tuesday",
      "wednesday",
      "thursday",
      "friday",
      "saturday",
      "sunday",
    ]),
    time: Schema.String.check(Schema.isPattern(/^([01]\d|2[0-3]):[0-5]\d$/)),
  }),
]);

const IdleCompactionMode = Schema.Literals(["onReturn", "beforeCacheExpires", "off"]);

const BoundedString = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256));

const ModelId = BoundedString.check(Schema.isTrimmed());

const TokenPrice = Schema.Number.check(Schema.isFinite(), Schema.isGreaterThanOrEqualTo(0));

const ModelIds = Schema.Array(BoundedString).check(Schema.isMaxLength(512));

/**
 * A model as the model picker names it: `instanceId` is the harness it runs on, `model` its id,
 * `options` the picker's option choices such as effort.
 */
export const ModelSelection = Schema.Struct({
  instanceId: BoundedString,
  model: BoundedString,
  options: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ id: BoundedString, value: Schema.Union([BoundedString, Schema.Boolean]) }),
    ).check(Schema.isMaxLength(32)),
  ),
});

/** A model the user starred: `provider` is the harness it runs on, `model` its id. */
export const ModelFavorite = Schema.Struct({ provider: BoundedString, model: BoundedString });

/** For one harness: the model ids the picker hides, and the order the user put models in. */
export const ModelPreferences = Schema.Struct({
  hiddenModels: defaulted(ModelIds, []),
  modelOrder: defaulted(ModelIds, []),
});

/** A user's own price for a model, in USD per million tokens; omitted cache rates use the input rate. */
export const UsageModelPriceOverride = Schema.Struct({
  inputCostPerMillionTokens: TokenPrice,
  outputCostPerMillionTokens: TokenPrice,
  cacheReadCostPerMillionTokens: Schema.optionalKey(TokenPrice),
  cacheWriteCostPerMillionTokens: Schema.optionalKey(TokenPrice),
});
export type UsageModelPriceOverride = typeof UsageModelPriceOverride.Type;

/**
 * A keybinding rule. `command` is an open string: the client owns the command list, so a newer
 * client can store a command an older server does not know.
 */
export const KeybindingRule = Schema.Struct({
  key: BoundedString,
  command: BoundedString,
  when: Schema.optionalKey(BoundedString),
});

const IsoTime = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/),
);

/** A workspace (an agent folder) by `<agentId>:<absolute folder path>`. */
const WorkspaceKey = Schema.String.check(Schema.isMaxLength(4352), Schema.isPattern(/^[^:/]+:\/./));

const WorkspaceTitle = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(200),
  Schema.isTrimmed(),
);
const WorkspaceFaviconPath = Schema.String.check(Schema.isMaxLength(1024));
const WorkspaceScripts = Schema.Array(Schema.Unknown).check(Schema.isMaxLength(64));
const WorkspaceThreadEnvMode = Schema.Literals(["local", "worktree"]);

/**
 * What Padcode keeps about one of the user's workspaces. Icon and scripts are stored as the
 * clients send them; clients validate them when they read.
 */
export const WorkspaceRecord = Schema.Struct({
  title: Schema.optionalKey(WorkspaceTitle),
  projectIcon: Schema.optionalKey(Schema.Unknown),
  faviconPath: Schema.optionalKey(WorkspaceFaviconPath),
  pinnedAt: Schema.optionalKey(IsoTime),
  archivedAt: Schema.optionalKey(IsoTime),
  scripts: Schema.optionalKey(WorkspaceScripts),
  defaultThreadEnvMode: Schema.optionalKey(WorkspaceThreadEnvMode),
});
export type WorkspaceRecord = typeof WorkspaceRecord.Type;

/** A change to one workspace's record: a field set to null is removed, fields not named are kept. */
export const WorkspaceRecordPatch = Schema.Struct({
  title: Schema.optionalKey(Schema.NullOr(WorkspaceTitle)),
  projectIcon: Schema.optionalKey(Schema.NullOr(Schema.Unknown)),
  faviconPath: Schema.optionalKey(Schema.NullOr(WorkspaceFaviconPath)),
  pinnedAt: Schema.optionalKey(Schema.NullOr(IsoTime)),
  archivedAt: Schema.optionalKey(Schema.NullOr(IsoTime)),
  scripts: Schema.optionalKey(Schema.NullOr(WorkspaceScripts)),
  defaultThreadEnvMode: Schema.optionalKey(Schema.NullOr(WorkspaceThreadEnvMode)),
});
export type WorkspaceRecordPatch = typeof WorkspaceRecordPatch.Type;

/**
 * Body of `PATCH /settings/workspaces`: changes by workspace key, each merged field by field into
 * the stored record while the row is locked, so edits to different workspaces or fields from
 * several devices never overwrite each other. Null removes a workspace's record. Responds like
 * `PATCH /settings`.
 */
export const WorkspacesPatch = Schema.Record(WorkspaceKey, Schema.NullOr(WorkspaceRecordPatch));
export type WorkspacesPatch = typeof WorkspacesPatch.Type;

/** The records after a `WorkspacesPatch`, as the API stores them; fields it doesn't name are kept. */
export function applyWorkspacesPatch<R extends object>(
  records: Readonly<Record<string, R>>,
  patch: WorkspacesPatch,
): Record<string, R> {
  const next: Record<string, R> = { ...records };
  for (const [key, change] of Object.entries(patch)) {
    const record: Record<string, unknown> =
      change === null ? {} : { ...(Object.hasOwn(records, key) ? records[key] : {}) };
    for (const [field, value] of Object.entries(change ?? {})) {
      if (value === null) delete record[field];
      else if (value !== undefined) record[field] = value;
    }
    if (Object.keys(record).length === 0) delete next[key];
    else next[key] = record as R;
  }
  return next;
}

/** Increases whenever a stored settings document needs a migration to read under this schema. */
export const SETTINGS_SCHEMA_VERSION = 1;

/**
 * A user's Padcode preferences, shared by all their devices. Every key has a default, so `{}`
 * decodes to the default settings and a stored document holds only the keys the user changed.
 */
export const Settings = Schema.Struct({
  notificationMode: defaulted(
    Schema.Literals(["off", "notifications", "sound", "notifications-and-sound"]),
    "off",
  ),
  inAppNotificationsEnabled: defaulted(Schema.Boolean, false),

  language: defaulted(Schema.String.check(Schema.isMaxLength(32)), "en"),
  timestampFormat: defaulted(Schema.Literals(["locale", "12-hour", "24-hour"]), "locale"),
  defaultTheme: defaulted(Schema.String.check(Schema.isMaxLength(64)), ""),
  /** Stamped by the API when a patch names `defaultTheme`; a later save gets a later time. */
  defaultThemeSetAt: defaulted(Schema.String.check(Schema.isMaxLength(64)), ""),
  defaultAppearance: defaulted(Schema.Literals(["", "light", "dark", "system"]), ""),
  /** Stamped by the API when a patch names `defaultAppearance`; a later save gets a later time. */
  defaultAppearanceSetAt: defaulted(Schema.String.check(Schema.isMaxLength(64)), ""),
  appearanceContrast: defaulted(intBetween(50, 200), 100),
  glassOpacity: defaulted(intBetween(40, 100), 80),
  panelAnimationDurationMs: defaulted(intBetween(0, 400), 0),
  environmentIdentificationMode: defaulted(
    Schema.Literals(["artwork", "nightly-artwork", "dev-artwork", "pill", "none"]),
    "artwork",
  ),
  fontSizeInterface: defaulted(intBetween(12, 20), 16),
  fontSizePrompt: defaulted(intBetween(12, 20), 14),
  fontSizeCode: defaulted(intBetween(10, 18), 13),
  fontSizeTerminal: defaulted(intBetween(8, 20), 12),
  fontFamilyCode: defaulted(FontFamily, ""),
  fontFamilyComposer: defaulted(FontFamily, ""),
  fontFamilySans: defaulted(FontFamily, ""),
  fontFamilyTerminal: defaulted(FontFamily, ""),
  fontSmoothing: defaulted(Schema.Boolean, true),
  wordWrap: defaulted(Schema.Boolean, true),
  mathRenderingEnabled: defaulted(Schema.Boolean, false),

  chatWidth: defaulted(Schema.Literals(["comfortable", "wide", "full"]), "comfortable"),
  htmlPreviewWidth: defaulted(Schema.Literals(["chat", "wide", "full"]), "chat"),
  effortDisplay: defaulted(Schema.Literals(["label", "bars"]), "label"),
  toolCallVisibility: defaulted(
    Schema.Literals(["showAll", "hideSuccessful", "hideAll", "zen"]),
    "showAll",
  ),
  showSandboxSleepWakeNotices: defaulted(Schema.Boolean, false),
  showSandboxRestartNotices: defaulted(Schema.Boolean, false),
  showRuntimeUpgradeNotices: defaulted(Schema.Boolean, false),
  composerRichTextEnabled: defaulted(Schema.Boolean, true),
  persistComposerContextStrip: defaulted(Schema.Boolean, false),
  sendShortcut: defaulted(Schema.Literals(["enter", "mod-enter-multiline", "mod-enter"]), "enter"),
  followUpBehavior: defaulted(Schema.Literals(["queue", "steer"]), "steer"),
  idleCompaction: defaulted(IdleCompactionMode, "onReturn"),
  sideThreadOpenTarget: defaulted(Schema.Literals(["panel", "main"]), "panel"),
  proactivePanelsEnabled: defaulted(Schema.Boolean, false),
  showSkillsInSlashMenu: defaulted(Schema.Boolean, true),
  screenReaderAnnouncements: defaulted(
    Schema.Literals(["status", "messages", "everything"]),
    "status",
  ),
  screenReaderWindowTitle: defaulted(Schema.Boolean, false),
  threadDetailsItems: defaulted(Schema.Record(Schema.String, Schema.Boolean), {}),
  threadDetailsOrder: defaulted(Schema.Array(Schema.String), []),
  voiceShortcutMode: defaulted(Schema.Literals(["auto", "hold", "toggle"]), "auto"),
  speechLanguage: defaulted(SpeechLanguage, "auto"),
  speechCustomWords: defaulted(SpeechCustomWords, []),

  confirmQuit: defaulted(Schema.Literals(["direct", "hold", "double-click"]), "hold"),
  confirmThreadArchive: defaulted(Schema.Boolean, false),
  confirmThreadDelete: defaulted(Schema.Boolean, true),
  confirmThreadUnpin: defaulted(Schema.Boolean, false),
  confirmTerminalClose: defaulted(Schema.Boolean, true),

  diffColorScheme: defaulted(Schema.Literals(["red-green", "blue-orange"]), "red-green"),
  diffLayout: defaulted(Schema.Literals(["stacked", "split"]), "stacked"),
  diffFilesCollapsed: defaulted(Schema.Boolean, true),
  diffIgnoreWhitespace: defaulted(Schema.Boolean, true),

  sidebarThreadSortOrder: defaulted(Schema.Literals(["updated_at", "created_at"]), "updated_at"),
  sidebarRowLayout: defaulted(Schema.Record(Schema.String, Schema.Array(Schema.String)), {}),
  sidebarWorkingShelfEnabled: defaulted(Schema.Boolean, true),
  sidebarAutoSettleAfterDays: defaulted(Schema.NullOr(intBetween(1, 90)), 7),
  sidebarAutoSettleKeepPullRequests: defaulted(Schema.Boolean, false),
  sidebarAutoSettleOnMerge: defaulted(Schema.Boolean, true),
  snoozePresets: defaulted(Schema.Array(SnoozePreset).check(Schema.isMaxLength(8)), [
    { kind: "after", minutes: 60 },
    { kind: "after", minutes: 180 },
    { kind: "at", day: "today", time: "18:00" },
    { kind: "at", day: "tomorrow", time: "09:00" },
    { kind: "at", day: "monday", time: "09:00" },
  ]),
  hiddenThreadTags: defaulted(Schema.Array(Schema.String), []),
  hideTaggedThreads: defaulted(Schema.Boolean, false),

  pullRequestMergeMethod: defaulted(Schema.NullOr(PullRequestMergeMethod), null),
  pullRequestMergeMethodOverrides: defaulted(
    Schema.Record(Schema.String, PullRequestMergeMethod),
    {},
  ),
  pullRequestLinksOpenInApp: defaulted(Schema.Boolean, true),

  boringSidebarEnabled: defaulted(Schema.Boolean, false),
  boringSidebarMultilineRows: defaulted(Schema.Boolean, false),
  guestSharingEnabled: defaulted(Schema.Boolean, false),

  onboardingCompletedAt: defaulted(Schema.NullOr(Schema.String), null),
  githubStarPromptDismissed: defaulted(Schema.Boolean, false),

  /** The model new threads start on; null picks the first available model. */
  defaultModelSelection: defaulted(Schema.NullOr(ModelSelection), null),
  favorites: defaulted(Schema.Array(ModelFavorite).check(Schema.isMaxLength(512)), []),
  /** By harness. */
  providerModelPreferences: defaulted(Schema.Record(BoundedString, ModelPreferences), {}),

  keybindings: defaulted(Schema.Array(KeybindingRule).check(Schema.isMaxLength(256)), []),

  /** The user's prices by model id, in place of the automatic price; a mapped model takes its target's. */
  usagePriceOverrides: defaulted(Schema.Record(ModelId, UsageModelPriceOverride), {}),
  /** A model id as the harness reports it → the model id its usage is counted and priced as. */
  usageModelAliases: defaulted(Schema.Record(ModelId, ModelId), {}),

  workspaces: defaulted(Schema.Record(WorkspaceKey, WorkspaceRecord), {}),
});
export type Settings = typeof Settings.Type;

/**
 * Body of `PATCH /settings`: keys to replace whole; others keep their stored value, and the row is
 * locked while a patch merges, so for one key the last write wins. Defaults are in
 * `Schema.decodeSync(Settings)({})`. `workspaces` changes only through `PATCH /settings/workspaces`.
 */
export type SettingsPatch = Partial<
  Omit<Settings, "defaultThemeSetAt" | "defaultAppearanceSetAt" | "workspaces">
>;

/**
 * Response header of `GET` and `PATCH /settings`: the user's `/events` cursor the returned settings
 * are current as of. A `settings.changed` event with a higher id, or a response with a higher
 * cursor, holds newer settings.
 */
export const SETTINGS_CURSOR_HEADER = "padcode-events-cursor";

/** Byte budget for a settings patch, excluding the separately bounded personal dictionary. */
export const MAX_SETTINGS_BYTES = 64 * 1024;
