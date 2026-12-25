import { cloudSpeechLanguages, effectiveSpeechLanguage } from "@t3tools/shared/speech";
import {
  throwIfVoiceTranscriptionAborted,
  type VoiceInputErrorCode,
  VoiceTranscriptionError,
  type VoiceTranscriptionOptions,
} from "@t3tools/client-runtime/voice-input";
import type { SpeechTranscriptionOptions } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import { isPadcodeApiError, transcribeVoice } from "../padcodeApi";
import { createBrowserPcmCapture } from "./browserPcmCapture";

const isVoiceTranscriptionError = Schema.is(VoiceTranscriptionError);

export function createBrowserVoiceInputPlatform(input: {
  readonly revision: string;
  readonly getTranscriptionOptions: () => SpeechTranscriptionOptions;
  readonly getMicrophoneId: () => string | Promise<string>;
  readonly onLevel: (level: number) => void;
  readonly onDurationLimit: () => void;
  readonly onError: (message: string, code?: VoiceInputErrorCode) => void;
}) {
  return createBrowserPcmCapture(input, async (options) => {
    const { revision } = input;
    const recordingOptions = input.getTranscriptionOptions();
    throwIfVoiceTranscriptionAborted(options.signal);
    return {
      locale: effectiveSpeechLanguage(cloudSpeechLanguages, recordingOptions.speechLanguage),
      transcribe: async (uri: string, { signal }: VoiceTranscriptionOptions) => {
        try {
          const response = await fetch(uri, { signal });
          const pcm = new Uint8Array(await response.arrayBuffer());
          const text = await transcribeVoice(pcm, recordingOptions, revision, signal);
          throwIfVoiceTranscriptionAborted(signal);
          return text;
        } catch (cause) {
          throwIfVoiceTranscriptionAborted(signal);
          if (isVoiceTranscriptionError(cause)) throw cause;
          throw new VoiceTranscriptionError({
            code: "transcription-failed",
            message:
              isPadcodeApiError(cause) && cause.status !== 0
                ? cause.message
                : m(msg("Voice transcription failed. Check the destination in Settings → Voice.")),
            cause,
          });
        }
      },
    };
  });
}
