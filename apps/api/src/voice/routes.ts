import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as SqlClient from "effect/sql/SqlClient";

import * as Auth from "../auth.ts";
import { ApiConfig } from "../config.ts";
import { decrypt, deriveKey, encrypt } from "../crypto.ts";
import { ApiError } from "../http.ts";
import * as Providers from "./providers.ts";
import { applyCustomWords, removeFillerWords } from "./text.ts";

const SAMPLE_RATE = 16_000;
const MAX_AUDIO_SECONDS = 5 * 60;
export const MAX_AUDIO_BYTES = SAMPLE_RATE * Float32Array.BYTES_PER_ELEMENT * MAX_AUDIO_SECONDS;
const MAX_OPTIONS_BYTES = 300_000;
const MAX_TRANSCRIPTIONS_PER_USER = 2;
const MAX_BODY_BYTES = 4 + MAX_OPTIONS_BYTES + MAX_AUDIO_BYTES;

const noStore = { "cache-control": "no-store" };

const ApiKey = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4096),
  Schema.isPattern(/^(?![a-z][a-z\d+.-]*:\/\/)[!-~]+$/i),
);

const VoiceConfigInput = Schema.Struct({
  provider: Schema.Literals(Providers.PROVIDERS),
  model: Schema.optionalKey(Schema.String),
  apiKey: Schema.optionalKey(Schema.String),
});

const isApiKey = Schema.is(ApiKey);

const Word = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(50));

const TranscriptionOptions = Schema.Struct({
  speechLanguage: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(2), Schema.isMaxLength(16)),
  ),
  speechCustomWords: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ term: Word, aliases: Schema.Array(Word).check(Schema.isMaxLength(8)) }),
    ).check(
      Schema.isMaxLength(100),
      Schema.makeFilter((entries) => {
        const keys = entries
          .flatMap(({ term, aliases }) => [term, ...aliases])
          .map((spelling) => spelling.trim().normalize("NFC").toLocaleLowerCase());
        return keys.every(Boolean) && new Set(keys).size === keys.length
          ? true
          : "Custom words and aliases must be unique and nonempty";
      }),
    ),
  ),
  speechHints: Schema.optionalKey(Schema.Array(Word).check(Schema.isMaxLength(8))),
  speechRemoveFillerWords: Schema.optionalKey(Schema.Boolean),
  speechSilenceFiltering: Schema.optionalKey(Schema.Boolean),
});

const decodeOptions = Schema.decodeUnknownOption(Schema.fromJsonString(TranscriptionOptions));

const invalidAudio = new ApiError({
  status: 400,
  code: "invalid_audio",
  message: "The request must carry speech options and 16 kHz mono Float32 PCM audio",
});

const audioTooLarge = new ApiError({
  status: 413,
  code: "audio_too_large",
  message: `Recordings are limited to ${MAX_AUDIO_SECONDS / 60} minutes`,
});

const notConfigured = new ApiError({
  status: 409,
  code: "voice_not_configured",
  message: "Set up a transcription provider and API key in voice settings",
});

const busy = new ApiError({
  status: 429,
  code: "voice_busy",
  message: "Another transcription is still running. Try again when it finishes.",
});

const invalidConfig = (message: string) =>
  new ApiError({ status: 400, code: "invalid_voice_config", message });

/**
 * `POST /voice/transcribe` body: a little-endian uint32 byte length of the options JSON, the
 * UTF-8 options JSON, then 16 kHz mono little-endian Float32 PCM samples in [-1, 1].
 */
export function decodeTranscribeBody(body: Uint8Array) {
  if (body.byteLength < 4) return undefined;
  const view = new DataView(body.buffer, body.byteOffset, body.byteLength);
  const length = view.getUint32(0, true);
  if (length > MAX_OPTIONS_BYTES || 4 + length >= body.byteLength) return undefined;
  let json: string;
  try {
    json = new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(4, 4 + length));
  } catch {
    return undefined;
  }
  const options = decodeOptions(json);
  if (options._tag === "None") return undefined;
  const pcm = body.subarray(4 + length);
  if (pcm.byteLength > MAX_AUDIO_BYTES || pcm.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0)
    return undefined;
  const samples =
    pcm.byteOffset % Float32Array.BYTES_PER_ELEMENT === 0
      ? new Float32Array(
          pcm.buffer,
          pcm.byteOffset,
          pcm.byteLength / Float32Array.BYTES_PER_ELEMENT,
        )
      : new Float32Array(Uint8Array.from(pcm).buffer);
  for (const sample of samples) {
    if (!Number.isFinite(sample) || sample < -1 || sample > 1) return undefined;
  }
  return { options: options.value, samples };
}

const maskKey = (key: string) => `••••${key.length >= 12 ? key.slice(-4) : ""}`;

interface StoredConfig {
  readonly provider: Providers.Provider;
  readonly model: string;
  readonly apiKey: Redacted.Redacted<string> | undefined;
}

const keyAad = (userId: string) => `voice_settings:${userId}`;
const tryDecrypt = Option.liftThrowable(decrypt);

const loadConfig = Effect.fn("loadVoiceConfig")(function* (key: Uint8Array, userId: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    readonly provider: Providers.Provider;
    readonly model: string;
    readonly key_ciphertext: Uint8Array;
  }>`
    SELECT provider, model, key_ciphertext FROM voice_settings WHERE user_id = ${userId}
  `.pipe(Effect.orDie);
  if (row === undefined) return undefined;
  const apiKey = tryDecrypt(key, row.key_ciphertext, keyAad(userId));
  if (Option.isNone(apiKey))
    yield* Effect.logWarning("stored voice API key cannot be decrypted", { userId });
  return {
    provider: row.provider,
    model: row.model,
    apiKey: Option.getOrUndefined(Option.map(apiKey, Redacted.make)),
  } satisfies StoredConfig;
});

const configBody = (stored: StoredConfig | undefined) =>
  stored === undefined
    ? { configured: false, provider: null, model: null, maskedKey: null }
    : {
        configured: stored.apiKey !== undefined,
        provider: stored.provider,
        model: stored.model,
        maskedKey: stored.apiKey === undefined ? null : maskKey(Redacted.value(stored.apiKey)),
      };

const routes = Effect.gen(function* () {
  const config = yield* ApiConfig;
  const providers = yield* Providers.VoiceProviders;
  const key = deriveKey(Redacted.value(config.voiceKeySecret), "padcode-voice-key");

  const resolveModel = Effect.fn("resolveVoiceModel")(function* (
    provider: Providers.Provider,
    model: string | undefined,
  ) {
    if (provider !== "openrouter") {
      const fixed = Providers.FIXED_MODELS[provider];
      if (model !== undefined && model !== fixed)
        return yield* invalidConfig(`The ${provider} model is ${fixed}`);
      return fixed;
    }
    if (model === undefined || !Providers.isOpenRouterModel(model))
      return yield* invalidConfig("OpenRouter needs a model id such as author/model");
    const catalog = yield* providers.openRouterModels;
    if (!catalog.some(({ id }) => id === model))
      return yield* invalidConfig(`OpenRouter has no zero-retention transcription model ${model}`);
    return model;
  });

  const getConfig = Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const stored = yield* loadConfig(key, user.userId);
    return HttpServerResponse.jsonUnsafe(configBody(stored), { headers: noStore });
  });

  const putConfig = Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const sql = yield* SqlClient.SqlClient;
    const input = yield* HttpServerRequest.schemaBodyJson(VoiceConfigInput).pipe(
      Effect.mapError(() =>
        invalidConfig("provider (openai, xai or openrouter), model and apiKey are expected"),
      ),
    );
    const model = yield* resolveModel(input.provider, input.model);
    let apiKey = input.apiKey?.trim();
    if (apiKey !== undefined && !isApiKey(apiKey))
      return yield* invalidConfig("The API key is not valid");
    if (apiKey === undefined) {
      const stored = yield* loadConfig(key, user.userId);
      if (stored?.apiKey === undefined || stored.provider !== input.provider)
        return yield* invalidConfig(`An API key for ${input.provider} is required`);
      apiKey = Redacted.value(stored.apiKey);
    }
    const ciphertext = encrypt(key, apiKey, keyAad(user.userId));
    yield* sql`
      INSERT INTO voice_settings (user_id, provider, model, key_ciphertext)
      VALUES (${user.userId}, ${input.provider}, ${model}, ${ciphertext})
      ON CONFLICT (user_id) DO UPDATE
        SET provider = EXCLUDED.provider, model = EXCLUDED.model,
          key_ciphertext = EXCLUDED.key_ciphertext, updated_at = now()
    `.pipe(Effect.orDie);
    return HttpServerResponse.jsonUnsafe(
      configBody({ provider: input.provider, model, apiKey: Redacted.make(apiKey) }),
      { headers: noStore },
    );
  });

  const deleteConfig = Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`DELETE FROM voice_settings WHERE user_id = ${user.userId}`.pipe(Effect.orDie);
    return HttpServerResponse.empty({ status: 204 });
  });

  const listModels = Effect.gen(function* () {
    const models = yield* providers.openRouterModels;
    return HttpServerResponse.jsonUnsafe({ models });
  });

  const inFlight = new Map<string, number>();
  const transcriptionSlot = (userId: string) =>
    Effect.acquireRelease(
      Effect.suspend(() => {
        const running = inFlight.get(userId) ?? 0;
        if (running >= MAX_TRANSCRIPTIONS_PER_USER) return Effect.fail(busy);
        inFlight.set(userId, running + 1);
        return Effect.void;
      }),
      () =>
        Effect.sync(() => {
          const running = (inFlight.get(userId) ?? 1) - 1;
          if (running > 0) inFlight.set(userId, running);
          else inFlight.delete(userId);
        }),
    );

  const transcribe = Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (Number(request.headers["content-length"]) > MAX_BODY_BYTES) return yield* audioTooLarge;
    const stored = yield* loadConfig(key, user.userId);
    if (stored?.apiKey === undefined) return yield* notConfigured;
    yield* transcriptionSlot(user.userId);
    const body = yield* request.arrayBuffer.pipe(
      Effect.provideService(HttpServerRequest.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
      Effect.mapError(() => invalidAudio),
    );
    const decoded = decodeTranscribeBody(new Uint8Array(body));
    if (decoded === undefined) return yield* invalidAudio;
    if (stored.provider === "openrouter") {
      const catalog = yield* providers.openRouterModels;
      if (!catalog.some(({ id }) => id === stored.model)) return yield* Providers.modelUnavailable;
    }
    const { options } = decoded;
    const language = Providers.providerLanguage(options.speechLanguage ?? "auto");
    const customWords = options.speechCustomWords ?? [];
    const removeFiller = options.speechRemoveFillerWords ?? true;
    const text = yield* providers.transcribe({
      provider: stored.provider,
      model: stored.model,
      apiKey: stored.apiKey,
      samples: decoded.samples,
      language,
      customWords,
      hints: options.speechHints ?? [],
      removeFillerWords: removeFiller,
      silenceFiltering: options.speechSilenceFiltering ?? true,
    });
    const corrected = applyCustomWords(text, customWords);
    return HttpServerResponse.jsonUnsafe(
      { text: (removeFiller ? removeFillerWords(corrected, language) : corrected).trim() },
      { headers: noStore },
    );
  }).pipe(Effect.scoped);

  return Layer.mergeAll(
    HttpRouter.add("GET", "/voice/config", getConfig),
    HttpRouter.add("PUT", "/voice/config", putConfig),
    HttpRouter.add("DELETE", "/voice/config", deleteConfig),
    HttpRouter.add("GET", "/voice/models", listModels),
    HttpRouter.add("POST", "/voice/transcribe", transcribe),
  );
});

export const layer = Layer.unwrap(routes).pipe(
  Layer.provide(Auth.layerMiddleware),
  Layer.provide(Providers.layer),
);
