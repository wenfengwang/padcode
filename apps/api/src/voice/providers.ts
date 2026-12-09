import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { ApiError } from "../http.ts";
import { type CustomWord, recognitionWords } from "./text.ts";

export const PROVIDERS = ["openai", "xai", "openrouter"] as const;
export type Provider = (typeof PROVIDERS)[number];

export const FIXED_MODELS = {
  openai: "gpt-transcribe",
  xai: "grok-voice-transcribe-2.0",
} as const;

export const isOpenRouterModel = (model: string) =>
  model.length >= 3 &&
  model.length <= 160 &&
  /^(?!openrouter\/)[a-z\d][a-z\d.-]*\/[a-z\d][a-z\d._-]*$/i.test(model);

export const VoiceEndpoints = Context.Reference<{
  readonly openai: string;
  readonly xai: string;
  readonly openrouter: string;
  readonly openrouterCatalog: string;
}>("@t3tools/padcode-api/voice/providers/VoiceEndpoints", {
  defaultValue: () => ({
    openai: "https://api.openai.com/v1/audio/transcriptions",
    xai: "https://api.x.ai/v1/stt",
    openrouter: "https://openrouter.ai/api/v1/audio/transcriptions",
    openrouterCatalog:
      "https://openrouter.ai/api/v1/models?output_modalities=transcription&zdr=true",
  }),
});

const LANGUAGES = new Set(
  "ar bg ca cs da de el en es fa fi fr hi hr hu id it ja ko mk ms nl pl pt ro ru sk sv th tr uk ur vi zh".split(
    " ",
  ),
);

export const providerLanguage = (intent: string) => (LANGUAGES.has(intent) ? intent : "auto");

export interface TranscribeInput {
  readonly provider: Provider;
  readonly model: string;
  readonly apiKey: Redacted.Redacted<string>;
  readonly samples: Float32Array;
  readonly language: string;
  readonly customWords: ReadonlyArray<CustomWord>;
  readonly hints: ReadonlyArray<string>;
  readonly removeFillerWords: boolean;
  readonly silenceFiltering: boolean;
}

export interface OpenRouterModel {
  readonly id: string;
  readonly name: string;
}

export class VoiceProviders extends Context.Service<
  VoiceProviders,
  {
    readonly transcribe: (input: TranscribeInput) => Effect.Effect<string, ApiError>;
    readonly openRouterModels: Effect.Effect<ReadonlyArray<OpenRouterModel>, ApiError>;
  }
>()("@t3tools/padcode-api/voice/providers/VoiceProviders") {}

const Transcript = Schema.Struct({ text: Schema.String });
const OpenRouterCatalog = Schema.Struct({
  data: Schema.Array(Schema.Struct({ id: Schema.String, name: Schema.optionalKey(Schema.String) })),
});

const providerUnavailable = new ApiError({
  status: 502,
  code: "voice_provider_unavailable",
  message: "The transcription provider is unavailable. Try again later.",
});

export const modelUnavailable = new ApiError({
  status: 502,
  code: "voice_model_unavailable",
  message: "The transcription model is not available.",
});

const providerFailure = (provider: Provider, status: number) => {
  if (status === 429)
    return new ApiError({
      status: 429,
      code: "voice_rate_limited",
      message: "The transcription provider is rate limiting this key. Try again later.",
    });
  if (status === 402)
    return new ApiError({
      status: 502,
      code: "voice_provider_billing",
      message:
        "The transcription provider refused the request for billing reasons (credits or quota).",
    });
  if (status === 401 || status === 403)
    return new ApiError({
      status: 502,
      code: "voice_key_rejected",
      message: "The transcription provider rejected the API key.",
    });
  if (status === 404 && provider === "openrouter") return modelUnavailable;
  return providerUnavailable;
};

function wave(samples: Float32Array) {
  const buffer = new ArrayBuffer(44 + samples.length * 2);
  const view = new DataView(buffer);
  const tag = (at: number, value: string) =>
    new Uint8Array(buffer, at, 4).set(new TextEncoder().encode(value));
  tag(0, "RIFF");
  view.setUint32(4, buffer.byteLength - 8, true);
  tag(8, "WAVE");
  tag(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, 16_000, true);
  view.setUint32(28, 32_000, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  tag(36, "data");
  view.setUint32(40, buffer.byteLength - 44, true);
  for (let index = 0; index < samples.length; index++) {
    const sample = samples[index]!;
    view.setInt16(44 + index * 2, Math.round(sample * (sample < 0 ? 32768 : 32767)), true);
  }
  return buffer;
}

function formBody(provider: "openai" | "xai", audio: ArrayBuffer, input: TranscribeInput) {
  const form = new FormData();
  form.set("model", FIXED_MODELS[provider]);
  if (input.language !== "auto")
    form.set(provider === "openai" ? "languages[]" : "language", input.language);
  for (const term of recognitionWords(input.hints, input.customWords)) {
    if (provider === "openai" && /[<>\r\n]/.test(term)) continue;
    form.append(provider === "openai" ? "keywords[]" : "keyterm", term);
  }
  if (provider === "xai") {
    if (input.language !== "auto") form.set("format", "true");
    form.set("filler_words", String(!input.removeFillerWords));
    if (!input.silenceFiltering) form.set("vad_threshold", "0");
  }
  form.set("file", new Blob([audio], { type: "audio/wav" }), "dictation.wav");
  return HttpClientRequest.bodyFormData(form);
}

const openRouterBody = (audio: ArrayBuffer, input: TranscribeInput) =>
  HttpClientRequest.bodyJsonUnsafe({
    model: input.model,
    input_audio: { data: Buffer.from(audio).toString("base64"), format: "wav" },
    ...(input.language !== "auto" ? { language: input.language } : {}),
    provider: { zdr: true },
  });

const TRANSCRIBE_TIMEOUT = Duration.minutes(2);

export const layer = Layer.effect(VoiceProviders)(
  Effect.gen(function* () {
    const endpoints = yield* VoiceEndpoints;
    const http = yield* HttpClient.HttpClient;
    const execute = (request: HttpClientRequest.HttpClientRequest) =>
      http
        .execute(request)
        .pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
        );

    const transcribe = Effect.fn("VoiceProviders.transcribe")(
      function* (input: TranscribeInput) {
        const audio = wave(input.samples);
        const request = HttpClientRequest.post(endpoints[input.provider]).pipe(
          HttpClientRequest.bearerToken(input.apiKey),
          HttpClientRequest.acceptJson,
          input.provider === "openrouter"
            ? openRouterBody(audio, input)
            : formBody(input.provider, audio, input),
        );
        const response = yield* execute(request).pipe(
          Effect.tapError((error) =>
            Effect.logWarning("voice provider request failed", {
              provider: input.provider,
              reason: error.reason._tag,
            }),
          ),
          Effect.mapError(() => providerUnavailable),
        );
        if (response.status < 200 || response.status >= 300) {
          yield* Effect.logWarning("voice provider refused", {
            provider: input.provider,
            status: response.status,
          });
          return yield* providerFailure(input.provider, response.status);
        }
        const { text } = yield* HttpClientResponse.schemaBodyJson(Transcript)(response).pipe(
          Effect.mapError(() => providerUnavailable),
        );
        return text;
      },
      Effect.timeoutOrElse({
        duration: TRANSCRIBE_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new ApiError({
              status: 504,
              code: "voice_provider_timeout",
              message: "The transcription provider did not answer in time.",
            }),
          ),
      }),
    );

    const fetchCatalog = Effect.gen(function* () {
      const response = yield* execute(HttpClientRequest.get(endpoints.openrouterCatalog)).pipe(
        Effect.mapError(() => providerUnavailable),
      );
      if (response.status < 200 || response.status >= 300) return yield* providerUnavailable;
      const { data } = yield* HttpClientResponse.schemaBodyJson(OpenRouterCatalog)(response).pipe(
        Effect.mapError(() => providerUnavailable),
      );
      return data.flatMap(({ id, name }) =>
        isOpenRouterModel(id) ? [{ id, name: name?.trim() || id }] : [],
      );
    });
    const openRouterModels = yield* Effect.cachedWithTTL(
      fetchCatalog.pipe(
        Effect.timeoutOrElse({
          duration: Duration.seconds(10),
          orElse: () => Effect.fail(providerUnavailable),
        }),
      ),
      (exit) => (Exit.isSuccess(exit) ? Duration.minutes(10) : Duration.zero),
    );

    return VoiceProviders.of({ transcribe, openRouterModels });
  }),
).pipe(Layer.provide(FetchHttpClient.layer));
