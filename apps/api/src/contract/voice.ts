import * as Schema from "effect/Schema";

export const VoiceProvider = Schema.Literals(["openai", "xai", "openrouter"]);
export type VoiceProvider = typeof VoiceProvider.Type;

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
