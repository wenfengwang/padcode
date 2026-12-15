import type { Event } from "@paddockai/server";
import * as Effect from "effect/Effect";

import {
  linkChangedAt,
  PR_LINKED_AT_METADATA_KEY,
  PR_URL_METADATA_KEY,
} from "../contract/github.ts";
import { pullRequestsCreatedBy } from "../github/createdPullRequests.ts";
import { call } from "../paddock.ts";
import { handler } from "./handlers.ts";

const CALL_LOOKBACK = 100;

type CreatedMessage = Extract<Event, { type: "message.created" }>["data"]["message"];

const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

function outputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (Array.isArray(output))
    return output.map((block) => outputText(record(block).text)).join("\n");
  const { output: text } = record(output);
  return typeof text === "string" ? text : "";
}

function commandText(input: unknown): string | null {
  const { command } = record(input);
  return typeof command === "string" ? command : null;
}

const onMainThread = (event: Event) => event.threadId === null || event.threadId === "main";

const shellResult = (message: CreatedMessage) =>
  message.kind === "assistant.tool_result" && message.content.tool === "shell" ? message : null;

/**
 * Links a thread to the pull request its own shell command opened with `gh pr create`, as T3 Code
 * did: the URL `gh` printed becomes `prUrl`, linked at the time the command's result was recorded,
 * unless the link changed at or after that time.
 */
export const make = Effect.sync(() =>
  handler({
    name: "created-pull-requests",
    types: ["message.created"],
    handle: Effect.fn("CreatedPullRequests.handle")(function* (event, { paddock }) {
      const { sessionId } = event;
      const result = shellResult(event.data.message);
      if (sessionId === null || !onMainThread(event) || result === null) return;
      const output = outputText(result.content.output);
      if (!output.includes("/pull/") || result.replyTo === null) return;
      const session = paddock.session(sessionId);
      const recent = yield* call(
        async (signal) =>
          await session.events.list(
            { before: event.seq ?? "head", types: ["message.created"], limit: CALL_LOOKBACK },
            { signal },
          ),
      );
      const shellCall = recent.data.flatMap((candidate) =>
        candidate.type === "message.created" &&
        onMainThread(candidate) &&
        candidate.data.message.id === result.replyTo &&
        candidate.data.message.kind === "assistant.tool_call" &&
        candidate.data.message.content.tool === "shell"
          ? [candidate.data.message.content.input]
          : [],
      )[0];
      const command = commandText(shellCall);
      if (command === null) return;
      const url = pullRequestsCreatedBy(command, output).at(-1);
      if (url === undefined) return;
      const current = yield* call((signal) => session.get({ signal })).pipe(
        Effect.catchIf(
          (error) => error.status === 404,
          () => Effect.undefined,
        ),
      );
      if (current === undefined || current.deleted) return;
      const changedAt = linkChangedAt(current.metadata);
      if (changedAt !== undefined && Date.parse(changedAt) >= Date.parse(event.recordedAt)) return;
      yield* call((signal) =>
        session.update(
          {
            metadata: {
              [PR_URL_METADATA_KEY]: url,
              [PR_LINKED_AT_METADATA_KEY]: event.recordedAt,
            },
          },
          { signal },
        ),
      );
    }),
  }),
);
