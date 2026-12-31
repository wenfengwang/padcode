import type { Event } from "@paddockai/server";
import * as Effect from "effect/Effect";

import {
  githubPullRequestKey,
  type PullRequestLink,
  pullRequestMetadataKey,
} from "../contract/github.ts";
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
  message.kind === "assistant.tool_result" && message.tool === "shell" ? message : null;

/**
 * Links a thread to each pull request its own shell command opened with `gh pr create`, as T3 Code
 * did, linked at the time the command's result was recorded; one the session already links, or
 * whose link changed in the session's log after that result, is left as it is.
 */
export const make = Effect.sync(() =>
  handler({
    name: "created-pull-requests",
    shared: true,
    types: ["message.created"],
    handle: Effect.fn("CreatedPullRequests.handle")(function* (event, { paddock }) {
      const { sessionId, seq } = event;
      const result = shellResult(event.data.message);
      if (sessionId === null || seq === undefined || !onMainThread(event) || result === null)
        return;
      const output = outputText(result.output);
      const callId = result.replyTo?.messageId;
      if (!output.includes("/pull/") || callId === undefined) return;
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
        candidate.data.message.id === callId &&
        candidate.data.message.kind === "assistant.tool_call" &&
        candidate.data.message.tool === "shell"
          ? [candidate.data.message.input]
          : [],
      )[0];
      const command = commandText(shellCall);
      if (command === null) return;
      const created = pullRequestsCreatedBy(command, output).flatMap((url) => {
        const threadKey = githubPullRequestKey(url);
        return threadKey === undefined ? [] : [{ key: pullRequestMetadataKey(threadKey), url }];
      });
      if (created.length === 0) return;
      const current = yield* call((signal) => session.get({ signal })).pipe(
        Effect.catchIf(
          (error) => error.status === 404,
          () => Effect.undefined,
        ),
      );
      if (current === undefined || current.deleted) return;
      const changed = new Set<string>();
      let after = seq;
      for (;;) {
        const later = yield* call(
          async (signal) =>
            await session.events.list(
              { after, types: ["session.metadata.updated"], limit: LATER_CHANGES },
              { signal },
            ),
        );
        for (const update of later.data) {
          if (update.type === "session.metadata.updated") {
            for (const key of Object.keys(update.data.changes)) changed.add(key);
          }
        }
        const last = later.data.at(-1)?.seq;
        if (later.nextCursor === null || last === undefined) break;
        after = last;
      }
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
