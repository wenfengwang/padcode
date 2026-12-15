import type { UsagePriceSettings } from "@t3tools/client-runtime/paddock-usage";
import { Settings } from "@t3tools/padcode-api/contract/settings";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { Atom } from "effect/reactivity";

import { fetchSettings } from "../padcodeApi";
import { subscribePadcodeEvents } from "../padcodeEvents";
import { appAtomRegistry } from "./atom-registry";

const LOAD_RETRY_MS = 5_000;

const DEFAULT_USER_SETTINGS = Schema.decodeSync(Settings)({});

let revision = 0;

/** The signed-in user's Padcode settings, shared by all their devices. */
const userSettingsAtom = Atom.make<Settings>(DEFAULT_USER_SETTINGS).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile-user-settings"),
);

/** The tags whose threads the lists hide, or null when none are hidden. */
export const userHiddenThreadTagsAtom = Atom.make((get): ReadonlyArray<string> | null => {
  const settings = get(userSettingsAtom);
  if (!settings.hideTaggedThreads) return null;
  const tags = settings.hiddenThreadTags.map((tag) => tag.trim()).filter((tag) => tag !== "");
  return tags.length > 0 ? tags : null;
}).pipe(Atom.withLabel("mobile-user-hidden-thread-tags"));

export const userUsagePriceSettingsAtom = Atom.make((get): UsagePriceSettings => {
  const { usagePriceOverrides, usageModelAliases } = get(userSettingsAtom);
  const previous = Option.getOrNull(get.self<UsagePriceSettings>());
  return previous?.usagePriceOverrides === usagePriceOverrides &&
    previous.usageModelAliases === usageModelAliases
    ? previous
    : { usagePriceOverrides, usageModelAliases };
}).pipe(Atom.withLabel("mobile-user-usage-prices"));

export const userSnoozePresetsAtom = Atom.make((get) => get(userSettingsAtom).snoozePresets).pipe(
  Atom.withLabel("mobile-user-snooze-presets"),
);

function publish(settings: Settings): void {
  appAtomRegistry.set(userSettingsAtom, settings);
}

/** Loads the signed-in user's settings and keeps them current from `/events` until stopped. */
export function startUserSettingsSync(): () => void {
  let stopped = false;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const load = () => {
    clearTimeout(retry);
    const loadRevision = revision;
    fetchSettings().then(
      (settings) => {
        if (stopped || revision !== loadRevision) return;
        publish(settings);
      },
      () => {
        if (!stopped) retry = setTimeout(load, LOAD_RETRY_MS);
      },
    );
  };
  const unsubscribe = subscribePadcodeEvents({
    onEvent: (event) => {
      if (event.type !== "settings.changed") return;
      revision += 1;
      publish(event.settings);
    },
    onLoad: load,
  });
  return () => {
    stopped = true;
    clearTimeout(retry);
    unsubscribe();
    publish(DEFAULT_USER_SETTINGS);
  };
}
