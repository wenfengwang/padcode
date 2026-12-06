// @effect-diagnostics globalTimers:off
// @effect-diagnostics cryptoRandomUUID:off
// @effect-diagnostics effectFnOpportunity:off
// @effect-diagnostics globalJsonInEffect:off
/**
 * Text generation through Paddock (plan §2.6). Paddock 0.1 has no one-shot completion route, so a
 * request runs as a throwaway session on the project's agent: send the prompt, wait for the turn
 * to end, read the last answer, delete the session. Thread titles skip the round trip.
 */
import { TextGenerationError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type { ProviderTextGeneration } from "@t3tools/provider-core/server/textGeneration";
import {
  decodeJsonReply,
  fromRunner,
  withoutInvestigation,
  type Runner,
} from "@t3tools/provider-core/server/textGenerationOperations";
import {
  sanitizeThreadTitle,
  toJsonSchemaObject,
} from "@t3tools/provider-core/server/textGenerationUtils";

import { paddockApi, parseSandboxPath } from "../sandbox.ts";
import { toPermissionMode } from "./mapping.ts";

const TEXT_GENERATION_TIMEOUT_MS = 5 * 60_000;

async function runThrowawaySession(input: {
  readonly agentId: string;
  readonly cwd: string;
  readonly harness: string;
  readonly model: string;
  readonly prompt: string;
}): Promise<string> {
  const api = paddockApi();
  const session = await api.sessions.create(input.agentId, {
    key: `textgen-${crypto.randomUUID()}`,
    harness: input.harness,
    cwd: input.cwd,
    config: {
      model: input.model,
      permissionMode: toPermissionMode("auto", input.harness),
    } as never,
    metadata: { app: "paddock-code", purpose: "text-generation" },
  });
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TEXT_GENERATION_TIMEOUT_MS);
  try {
    const receipt = await api.sessions.send(input.agentId, {
      session: { id: session.id },
      message: { text: input.prompt },
    });
    let answer = "";
    const stream = api.agents.stream(input.agentId, {
      session: session.id,
      after: receipt.seq - 1,
      signal: controller.signal,
    });
    for await (const frame of stream) {
      if (frame.type !== "event") continue;
      const event = frame.event;
      if (event.type === "message.created") {
        const message = (event.data as { message?: { kind: string; content?: { text?: unknown } } })
          .message;
        if (
          (message?.kind === "assistant.text" || message?.kind === "assistant.result") &&
          typeof message.content?.text === "string" &&
          message.content.text.trim()
        )
          answer = message.content.text;
      } else if (event.type === "session.turn.ended") {
        const data = event.data as { outcome: string; error: string | null };
        stream.close();
        if (data.outcome !== "completed")
          throw new Error(data.error ?? `the turn ended ${data.outcome}`);
        return answer;
      }
    }
    throw new Error(controller.signal.aborted ? "timed out" : "the stream ended before the turn");
  } finally {
    clearTimeout(timer);
    await api.sessions.delete(session.id).catch(() => undefined);
  }
}

export function makePaddockTextGeneration(options: {
  readonly harness: string;
}): ProviderTextGeneration {
  const run: Runner = Effect.fn("PaddockTextGeneration.run")(function* (request) {
    const location = parseSandboxPath(request.cwd);
    if (!location)
      return yield* new TextGenerationError({
        operation: request.operation,
        detail: "Paddock text generation needs a project in a Paddock sandbox.",
      });
    const schema = JSON.stringify(toJsonSchemaObject(request.outputSchema));
    const prompt = `${request.prompt}\n\nDo not use any tools and do not change any files. Reply with only one JSON object that matches this JSON schema, and nothing else:\n${schema}`;
    const text = yield* Effect.tryPromise({
      try: () =>
        runThrowawaySession({
          agentId: location.agentId,
          cwd: location.path,
          harness: options.harness,
          model: request.modelSelection.model,
          prompt,
        }),
      catch: (cause) =>
        new TextGenerationError({
          operation: request.operation,
          detail: `Paddock text generation failed: ${cause instanceof Error ? cause.message : String(cause)}`,
          cause,
        }),
    });
    return yield* decodeJsonReply(request, "Paddock", text);
  });
  const generation = fromRunner("PaddockTextGeneration", withoutInvestigation("Paddock", run));
  return {
    ...generation,
    // Plan §2.6: a title is the first line of the first message, without a model round trip.
    generateThreadTitle: (input) =>
      Effect.succeed({
        title:
          sanitizeThreadTitle(input.message.split("\n").find((line) => line.trim() !== "") ?? "") ||
          "New thread",
      }),
    generateTranscriptionPostProcessing: (input) =>
      Effect.fail(
        new TextGenerationError({
          operation: "generateTranscriptionPostProcessing",
          detail: `Paddock does not post-process transcriptions (${input.cwd}).`,
        }),
      ),
  };
}
