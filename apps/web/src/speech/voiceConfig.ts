import { useAtomValue } from "@effect/atom-react";
import { createVoiceConfigStore } from "@t3tools/client-runtime/voice-input";
import { AsyncResult } from "effect/reactivity";

import { subscribeDocumentReturn } from "../lib/documentActivity";
import { deleteVoiceConfig, fetchVoiceConfig, saveVoiceConfig } from "../padcodeApi";
import { subscribePadcodeEvents } from "../padcodeEvents";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { userSettingsLoadedAtom } from "../state/userSettings";

const store = createVoiceConfigStore({
  registry: appAtomRegistry,
  fetch: fetchVoiceConfig,
  save: saveVoiceConfig,
  remove: deleteVoiceConfig,
  subscribe: subscribePadcodeEvents,
});

export function startVoiceConfigSync(userId: string) {
  const stop = store.start(userId);
  const unsubscribe = subscribeDocumentReturn(store.refresh);
  return () => {
    unsubscribe();
    stop();
  };
}

export const { refresh: refreshVoiceConfig, update: updateVoiceConfig } = store;
export const clearVoiceConfig = () => store.update(null);

export function useVoiceConfig() {
  const result = useAtomValue(store.configAtom);
  const settingsLoaded = useAtomValue(userSettingsLoadedAtom);
  return {
    settingsLoaded,
    config: AsyncResult.isSuccess(result) ? result.value : null,
    error: AsyncResult.isFailure(result) ? result.cause : null,
  };
}
