import { createVoiceConfigStore } from "@t3tools/client-runtime/voice-input";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import {
  deleteVoiceConfig,
  fetchVoiceConfig,
  fetchVoiceModels,
  saveVoiceConfig,
  toPadcodeApiError,
} from "../padcodeApi";
import { subscribePadcodeEvents } from "../padcodeEvents";
import { appAtomRegistry } from "./atom-registry";

export const {
  configAtom: voiceConfigAtom,
  start: startVoiceConfigSync,
  clear: clearVoiceConfig,
  refresh: refreshVoiceConfig,
  update: updateVoiceConfig,
} = createVoiceConfigStore({
  registry: appAtomRegistry,
  fetch: fetchVoiceConfig,
  save: saveVoiceConfig,
  remove: deleteVoiceConfig,
  subscribe: subscribePadcodeEvents,
});

export const configuredVoiceAtom = Atom.make((get) => {
  const config = get(voiceConfigAtom);
  return AsyncResult.isSuccess(config) && config.value?.configured ? config.value : null;
});

export const voiceModelsAtom = Atom.family((userId: string | null) =>
  Atom.make(
    userId === null
      ? Effect.succeed(null)
      : Effect.tryPromise({ try: fetchVoiceModels, catch: toPadcodeApiError }),
  ).pipe(Atom.withLabel("padcode-api:voice-models")),
);
