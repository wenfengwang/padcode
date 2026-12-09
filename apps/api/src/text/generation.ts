import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import { ApiError } from "../http.ts";
import * as Prompts from "./prompts.ts";

export interface TextModelConnection {
  readonly baseUrl: string;
  readonly apiKey: Redacted.Redacted<string>;
  readonly model: string;
}

/** The OpenAI-compatible chat model a user's text generation runs on, if they have one. */
export class TextModel extends Context.Service<
  TextModel,
  {
    readonly forUser: (userId: string) => Effect.Effect<TextModelConnection | undefined>;
  }
>()("@t3tools/padcode-api/text/generation/TextModel") {}

export interface CleanupInput {
  readonly transcript: string;
  readonly draft: Prompts.CleanupDraft;
  readonly instructions: string;
  readonly correctionCue: string;
}

export class TextGeneration extends Context.Service<
  TextGeneration,
  {
    readonly commitMessage: (
      userId: string,
      input: Prompts.CommitMessageInput,
    ) => Effect.Effect<{ readonly subject: string; readonly body: string }, ApiError>;
    readonly threadTitle: (
      userId: string,
      message: string,
    ) => Effect.Effect<string | undefined, ApiError>;
    readonly cleanTranscript: (userId: string, input: CleanupInput) => Effect.Effect<string, ApiError>;
  }
>()("@t3tools/padcode-api/text/generation/TextGeneration") {}

export const notConfigured = new ApiError({
  status: 409,
  code: "text_not_configured",
  message: "Set up a model provider for text generation",
});

const providerUnavailable = new ApiError({
  status: 502,
  code: "text_provider_unavailable",
  message: "The text generation provider is unavailable. Try again later.",
});

const invalidReply = new ApiError({
  status: 502,
  code: "text_invalid_reply",
  message: "The text generation model returned a reply Padcode could not read.",
});

const providerFailure = (status: number) => {
  if (status === 429)
    return new ApiError({
      status: 429,
      code: "text_rate_limited",
      message: "The text generation provider is rate limiting this key. Try again later.",
    });
  if (status === 402)
    return new ApiError({
      status: 502,
      code: "text_provider_billing",
      message:
        "The text generation provider refused the request for billing reasons (credits or quota).",
    });
  if (status === 401 || status === 403)
    return new ApiError({
      status: 502,
      code: "text_key_rejected",
      message: "The text generation provider rejected the API key.",
    });
  if (status === 404)
    return new ApiError({
      status: 502,
      code: "text_model_unavailable",
      message: "The text generation model is not available.",
    });
  return providerUnavailable;
};

const ChatCompletion = Schema.Struct({
  choices: Schema.Array(
    Schema.Struct({
      finish_reason: Schema.optionalKey(Schema.NullOr(Schema.String)),
      message: Schema.Struct({ content: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
    }),
  ),
});

const GENERATE_TIMEOUT = Duration.minutes(2);

export const layer = Layer.effect(TextGeneration)(
  Effect.gen(function* () {
    const models = yield* TextModel;
    const http = yield* HttpClient.HttpClient;

    const complete = Effect.fn("TextGeneration.complete")(
      function* <S extends Schema.Top>(userId: string, prompt: string, output: S) {
        const connection = yield* models.forUser(userId);
        if (connection === undefined) return yield* notConfigured;
        const request = HttpClientRequest.post(
          `${connection.baseUrl.replace(/\/+$/, "")}/chat/completions`,
        ).pipe(
          HttpClientRequest.bearerToken(connection.apiKey),
          HttpClientRequest.acceptJson,
          HttpClientRequest.bodyJsonUnsafe({
            model: connection.model,
            messages: [{ role: "user", content: prompt }],
          }),
        );
        const response = yield* http.execute(request).pipe(
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.provideService(HttpClient.TracerPropagationEnabled, false),
          Effect.tapError((error) =>
            Effect.logWarning("text provider request failed", { reason: error.reason._tag }),
          ),
          Effect.mapError(() => providerUnavailable),
        );
        if (response.status < 200 || response.status >= 300) {
          yield* Effect.logWarning("text provider refused", { status: response.status });
          return yield* providerFailure(response.status);
        }
        const completion = yield* HttpClientResponse.schemaBodyJson(ChatCompletion)(response).pipe(
          Effect.mapError(() => invalidReply),
        );
        const choice = completion.choices[0];
        const text = choice?.message.content?.trim();
        if (!text || choice?.finish_reason === "length") return yield* invalidReply;
        return yield* Schema.decodeEffect(Schema.fromJsonString(output))(
          Prompts.extractJsonObject(text),
        ).pipe(Effect.mapError(() => invalidReply));
      },
      Effect.timeoutOrElse({
        duration: GENERATE_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new ApiError({
              status: 504,
              code: "text_provider_timeout",
              message: "The text generation provider did not answer in time.",
            }),
          ),
      }),
    );

    return TextGeneration.of({
      commitMessage: Effect.fn("TextGeneration.commitMessage")(function* (userId, input) {
        const generated = yield* complete(
          userId,
          Prompts.commitMessagePrompt(input),
          Prompts.CommitMessageOutput,
        );
        const subject = Prompts.sanitizeCommitSubject(generated.subject);
        if (subject === "") return yield* invalidReply;
        return { subject, body: generated.body.trim() };
      }),
      threadTitle: Effect.fn("TextGeneration.threadTitle")(function* (userId, message) {
        const generated = yield* complete(
          userId,
          Prompts.threadTitlePrompt(message),
          Prompts.ThreadTitleOutput,
        );
        return Prompts.sanitizeThreadTitle(generated.title);
      }),
      cleanTranscript: Effect.fn("TextGeneration.cleanTranscript")(function* (userId, input) {
        if (input.transcript.trim() === "") return input.transcript;
        const generated = yield* complete(
          userId,
          Prompts.cleanupPrompt(
            input.instructions.trim() || Prompts.DEFAULT_CLEANUP_INSTRUCTIONS,
            input.transcript,
            input.draft,
            input.correctionCue,
          ),
          Prompts.CleanupOutput,
        );
        return generated.transcription.trim() || input.transcript;
      }),
    });
  }),
).pipe(Layer.provide(FetchHttpClient.layer));
