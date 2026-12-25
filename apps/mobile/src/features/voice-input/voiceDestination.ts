import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";
import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, type EnvironmentId } from "@t3tools/contracts";
import {
  VoiceTranscriptionError,
  type VoiceTranscriber,
} from "@t3tools/client-runtime/voice-input";
import { cloudSpeechLanguages, effectiveSpeechLanguage } from "@t3tools/shared/speech";
import * as Effect from "effect/Effect";
import { Atom, AsyncResult } from "effect/reactivity";
import { requireOptionalNativeModule } from "expo";

import { transcribeVoice } from "../../padcodeApi";
import { appAtomRegistry } from "../../state/atom-registry";
import { padcodeUserIdAtom } from "../../state/padcodeAuthState";
import {
  userSettingsLoadedAtom,
  userSpeechCustomWordsAtom,
  userSpeechLanguageAtom,
} from "../../state/userSettings";
import { voiceConfigAtom } from "../../state/voiceConfig";
import { uuidv4 } from "../../lib/uuid";
import { createEnvironmentTranscriber } from "./environmentTranscriber";
import { readVoiceGrant, writeVoiceGrant, type VoiceGrant } from "./voiceGrantStorage";

const storedGrant = Atom.make(Effect.promise(readVoiceGrant)).pipe(Atom.keepAlive);
const choice = Atom.make<VoiceGrant | null | undefined>(undefined).pipe(Atom.keepAlive);
export const voiceGrantAtom = Atom.make((get) => {
  const chosen = get(choice);
  if (chosen !== undefined) return chosen;
  return AsyncResult.getOrElse(get(storedGrant), () => null);
});

export function chooseVoiceDestination(environmentId: EnvironmentId | null) {
  // A failed change must not leave the old destination armed in this session.
  appAtomRegistry.set(choice, null);
  const grant: VoiceGrant | null =
    environmentId === null
      ? null
      : { id: uuidv4(), destination: { kind: "environment", environmentId } };
  writeVoiceGrant(grant);
  appAtomRegistry.set(choice, grant);
}

const native = requireOptionalNativeModule<{
  decodeRecording?: (uri: string) => Promise<Uint8Array>;
}>("T3VoiceTranscription");
export const hasEnvironmentVoiceCapture = typeof native?.decodeRecording === "function";

// The destination is fixed for the recording; language and dictionary follow the account until upload.
export const voiceRouteAtom = Atom.make((get) => {
  if (!hasEnvironmentVoiceCapture || get(padcodeUserIdAtom) === null) return null;
  const config = get(voiceConfigAtom);
  if (
    AsyncResult.isFailure(config) ||
    (AsyncResult.isSuccess(config) && config.value?.configured === false)
  ) {
    return { transcriber: null, reason: msg("Check your voice provider in Settings → Voice.") };
  }
  if (!AsyncResult.isSuccess(config) || !config.value?.configured || !get(userSettingsLoadedAtom)) {
    return { transcriber: null, reason: msg("Loading…") };
  }
  const { revision } = config.value;
  const { registry } = get;
  const transcriber: VoiceTranscriber = createEnvironmentTranscriber({
    canSend: () => registry.get(voiceRouteAtom)?.transcriber === transcriber,
    prepare: async () =>
      effectiveSpeechLanguage(cloudSpeechLanguages, registry.get(userSpeechLanguageAtom)),
    decode: (uri) => {
      if (!native?.decodeRecording)
        throw new VoiceTranscriptionError({
          code: "unavailable",
          message: m(msg("Update Padcode to use dictation.")),
        });
      return native.decodeRecording(uri);
    },
    upload: (pcm, signal) =>
      transcribeVoice(
        pcm,
        {
          ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
          speechLanguage: registry.get(userSpeechLanguageAtom),
          speechCustomWords: registry.get(userSpeechCustomWordsAtom),
        },
        revision,
        signal,
      ),
  });
  return { transcriber };
});
