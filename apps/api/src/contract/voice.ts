import * as Schema from "effect/Schema";

/** Fits a full dictionary even when every spelling must be JSON-escaped. */
export const SPEECH_MAX_OPTIONS_BYTES = 300_000;

export const SpeechLanguage = Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(16));

const Word = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(50));
export const SpeechHints = Schema.Array(Word).check(Schema.isMaxLength(8));
export const SpeechCustomWords = Schema.Array(
  Schema.Struct({ term: Word, aliases: Schema.Array(Word).check(Schema.isMaxLength(8)) }),
).check(
  Schema.isMaxLength(100),
  Schema.makeFilter((entries) => {
    const spellings = entries.flatMap(({ term, aliases }) => [term, ...aliases]);
    const keys = spellings.map((spelling) => spelling.trim().normalize("NFC").toLocaleLowerCase());
    return keys.every(Boolean) && new Set(keys).size === keys.length
      ? true
      : "Dictionary terms and aliases must be unique and nonempty.";
  }),
);

export const VoiceProvider = Schema.Literals(["openai", "xai", "openrouter"]);
export type VoiceProvider = typeof VoiceProvider.Type;

/** Send the revision from recording start on POST /voice/transcribe to reject a changed target. */
export const VOICE_REVISION_HEADER = "x-padcode-voice-revision";

/**
 * The user's transcription provider as `GET /voice/config` and `PUT /voice/config` return it, one
 * for all their devices. The API key is never returned; `configured` is false until a readable key
 * is stored.
 */
export const VoiceConfig = Schema.Union([
  Schema.Struct({
    configured: Schema.Literal(false),
    provider: Schema.NullOr(VoiceProvider),
    model: Schema.NullOr(Schema.String),
    maskedKey: Schema.Null,
  }),
  Schema.Struct({
    configured: Schema.Literal(true),
    provider: VoiceProvider,
    model: Schema.String,
    maskedKey: Schema.String,
    revision: Schema.String,
  }),
]);
export type VoiceConfig = typeof VoiceConfig.Type;

/**
 * Body of `PUT /voice/config`. OpenAI and xAI have a fixed model; OpenRouter needs one listed by
 * `GET /voice/models`. Without `apiKey` the stored key is kept, if it belongs to the same provider.
 */
export const VoiceConfigInput = Schema.Struct({
  provider: VoiceProvider,
  model: Schema.optionalKey(Schema.String),
  apiKey: Schema.optionalKey(Schema.String),
});
export type VoiceConfigInput = typeof VoiceConfigInput.Type;

/** An OpenRouter transcription model with zero data retention, as `GET /voice/models` lists it. */
export const VoiceModel = Schema.Struct({ id: Schema.String, name: Schema.String });
export type VoiceModel = typeof VoiceModel.Type;
