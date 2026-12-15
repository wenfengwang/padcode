import type { Event } from "@paddockai/server";
import * as Effect from "effect/Effect";

import { type PullRequestLink, pullRequestMetadataKey } from "../contract/github.ts";
import { pullRequestsCreatedBy } from "../github/createdPullRequests.ts";
import { call } from "../paddock.ts";
import { handler } from "./handlers.ts";

const CALL_LOOKBACK = 100;
const LATER_CHANGES = 1_000;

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
 * Links a thread to each pull request its own shell command opened with `gh pr create`, as T3 Code
 * did, linked at the time the command's result was recorded; one the session already links, or
 * whose link changed in the session's log after that result, is left as it is.
 */
export const make = Effect.sync(() =>
  handler({
    name: "created-pull-requests",
    types: ["message.created"],
    handle: Effect.fn("CreatedPullRequests.handle")(function* (event, { paddock }) {
      const { sessionId, seq } = event;
      const result = shellResult(event.data.message);
      if (sessionId === null || seq === undefined || !onMainThread(event) || result === null)
        return;
      const output = outputText(result.content.output);
      if (!output.includes("/pull/") || result.replyTo === null) return;
      const session = paddock.session(sessionId);
      const recent = yield* call(
        async (signal) =>
          await session.events.list(
            { before: seq, types: ["message.created"], limit: CALL_LOOKBACK },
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
      const created = pullRequestsCreatedBy(command, output).flatMap((url) => {
        const key = pullRequestMetadataKey(url);
        return key === null ? [] : [{ key, url }];
      });
      if (created.length === 0) return;
      const current = yield* call((signal) => session.get({ signal })).pipe(
        Effect.catchIf(
          (error) => error.status === 404,
          () => Effect.undefined,
        ),
      );
      if (current === undefined || current.deleted) return;
      const later = yield* call(
        async (signal) =>
          await session.events.list(
            { after: seq, types: ["session.metadata.updated"], limit: LATER_CHANGES },
            { signal },
          ),
      );
      const changed = new Set(
        later.data.flatMap((update) =>
          update.type === "session.metadata.updated" ? Object.keys(update.data.changes) : [],
        ),
      );
      const links: Record<string, PullRequestLink> = {};
      for (const { key, url } of created) {
        if (current.metadata[key] != null || changed.has(key)) continue;
        links[key] = { url, source: "created", linkedAt: event.recordedAt };
      }
      if (Object.keys(links).length === 0) return;
      yield* call((signal) => session.update({ metadata: links }, { signal })).pipe(
        Effect.catchIf(
          (error) => error.status === 413,
          () =>
            Effect.logWarning("the session's metadata has no room for another pull request", {
              sessionId,
            }),
        ),
      );
    }),
  }),
);
