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
import {
  SPEECH_MAX_OPTIONS_BYTES,
  SpeechCustomWords,
  SpeechHints,
  SpeechLanguage,
  VOICE_REVISION_HEADER,
  type VoiceConfig,
  VoiceConfigInput,
  type VoiceProvider,
} from "../contract/voice.ts";
import { decrypt, deriveKey, encrypt } from "../crypto.ts";
import * as Events from "../events.ts";
import { ApiError } from "../http.ts";
import * as Providers from "./providers.ts";
import { applyCustomWords, removeFillerWords } from "./text.ts";

const SAMPLE_RATE = 16_000;
const MAX_AUDIO_SECONDS = 5 * 60;
export const MAX_AUDIO_BYTES = SAMPLE_RATE * Float32Array.BYTES_PER_ELEMENT * MAX_AUDIO_SECONDS;
const MAX_TRANSCRIPTIONS_PER_USER = 2;
const MAX_BODY_BYTES = 4 + SPEECH_MAX_OPTIONS_BYTES + MAX_AUDIO_BYTES;

const noStore = { "cache-control": "no-store" };

const ApiKey = Schema.String.check(
  Schema.isMinLength(1),
  Schema.isMaxLength(4096),
  Schema.isPattern(/^(?![a-z][a-z\d+.-]*:\/\/)[!-~]+$/i),
);

const isApiKey = Schema.is(ApiKey);

const TranscriptionOptions = Schema.Struct({
  speechLanguage: Schema.optionalKey(SpeechLanguage),
  speechCustomWords: Schema.optionalKey(SpeechCustomWords),
  speechHints: Schema.optionalKey(SpeechHints),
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

const configChanged = new ApiError({
  status: 409,
  code: "voice_config_changed",
  message: "Voice settings changed. Check the transcription provider and record again.",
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
  if (length > SPEECH_MAX_OPTIONS_BYTES || 4 + length >= body.byteLength) return undefined;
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
  readonly provider: VoiceProvider;
  readonly model: string;
  readonly apiKey: Redacted.Redacted<string> | undefined;
  readonly revision: string;
}

const revisionColumn = (sql: SqlClient.SqlClient) =>
  sql`EXTRACT(EPOCH FROM updated_at)::text AS revision`;

const keyAad = (userId: string) => `voice_settings:${userId}`;
const tryDecrypt = Option.liftThrowable(decrypt);

const loadConfig = Effect.fn("loadVoiceConfig")(function* (key: Uint8Array, userId: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    readonly provider: VoiceProvider;
    readonly model: string;
    readonly key_ciphertext: Uint8Array;
    readonly revision: string;
  }>`
    SELECT provider, model, key_ciphertext, ${revisionColumn(sql)}
    FROM voice_settings WHERE user_id = ${userId}
  `.pipe(Effect.orDie);
  if (row === undefined) return undefined;
  const apiKey = tryDecrypt(key, row.key_ciphertext, keyAad(userId));
  if (Option.isNone(apiKey))
    yield* Effect.logWarning("stored voice API key cannot be decrypted", { userId });
  return {
    provider: row.provider,
    model: row.model,
    revision: row.revision,
    apiKey: Option.getOrUndefined(Option.map(apiKey, Redacted.make)),
  } satisfies StoredConfig;
});

const configBody = (stored: StoredConfig | undefined): VoiceConfig =>
  stored?.apiKey === undefined
    ? {
        configured: false,
        provider: stored?.provider ?? null,
        model: stored?.model ?? null,
        maskedKey: null,
      }
    : {
        configured: true,
        provider: stored.provider,
        model: stored.model,
        maskedKey: maskKey(Redacted.value(stored.apiKey)),
        revision: stored.revision,
      };

const routes = Effect.gen(function* () {
  const config = yield* ApiConfig;
  const providers = yield* Providers.VoiceProviders;
  const key = deriveKey(Redacted.value(config.voiceKeySecret), "padcode-voice-key");

  const resolveModel = Effect.fn("resolveVoiceModel")(function* (
    provider: VoiceProvider,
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

  const changeConfig = Effect.fn("changeVoiceConfig")(function* (
    userId: string,
    next: Omit<StoredConfig, "revision"> | null,
  ) {
    const sql = yield* SqlClient.SqlClient;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        // The owner row also serializes a first save against a delete, before a voice row exists.
        yield* sql`SELECT 1 FROM users WHERE user_id = ${userId} FOR NO KEY UPDATE`;
        if (next === null) {
          yield* sql`DELETE FROM voice_settings WHERE user_id = ${userId}`;
          return undefined;
        }
        const { provider, model, apiKey } = next;
        if (apiKey === undefined) {
          const stored = yield* loadConfig(key, userId);
          if (stored?.apiKey === undefined || stored.provider !== provider)
            return yield* invalidConfig(`An API key for ${provider} is required`);
          const [written] = yield* sql<{ revision: string }>`
            UPDATE voice_settings SET model = ${model}, updated_at = clock_timestamp()
            WHERE user_id = ${userId} RETURNING ${revisionColumn(sql)}
          `;
          if (!written) return yield* notConfigured;
          return { ...stored, model, revision: written.revision };
        }
        const ciphertext = encrypt(key, Redacted.value(apiKey), keyAad(userId));
        const [written] = yield* sql<{ revision: string }>`
          INSERT INTO voice_settings (user_id, provider, model, key_ciphertext, updated_at)
          VALUES (${userId}, ${provider}, ${model}, ${ciphertext}, clock_timestamp())
          ON CONFLICT (user_id) DO UPDATE
            SET provider = EXCLUDED.provider, model = EXCLUDED.model,
              key_ciphertext = EXCLUDED.key_ciphertext, updated_at = EXCLUDED.updated_at
          RETURNING ${revisionColumn(sql)}
        `;
        if (!written) return yield* notConfigured;
        return { ...next, revision: written.revision };
      }).pipe(Effect.tap(() => Events.publish(userId, { type: "voice.changed" }))),
    );
  });

  const putConfig = Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    const input = yield* HttpServerRequest.schemaBodyJson(VoiceConfigInput).pipe(
      Effect.mapError(() =>
        invalidConfig("provider (openai, xai or openrouter), model and apiKey are expected"),
      ),
    );
    const model = yield* resolveModel(input.provider, input.model);
    const apiKey = input.apiKey?.trim();
    if (apiKey !== undefined && !isApiKey(apiKey))
      return yield* invalidConfig("The API key is not valid");
    const saved = yield* changeConfig(user.userId, {
      provider: input.provider,
      model,
      apiKey: apiKey === undefined ? undefined : Redacted.make(apiKey),
    });
    return HttpServerResponse.jsonUnsafe(configBody(saved), { headers: noStore });
  });

  const deleteConfig = Effect.gen(function* () {
    const user = yield* Auth.CurrentUser;
    yield* changeConfig(user.userId, null);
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
    const revision = request.headers[VOICE_REVISION_HEADER];
    if (revision !== undefined && revision !== stored.revision) return yield* configChanged;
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
