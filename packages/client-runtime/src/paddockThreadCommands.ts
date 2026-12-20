import type { PaddockClient, Session } from "@paddockai/client";
import type {
  EnvironmentId,
  OrchestrationV2ThreadTranscript,
  ThreadId,
  ThreadTitleRegenerationOutcome,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { sessionMetadataPatch, type SessionMetadataPatch } from "./paddockSessions.ts";
import {
  readPaddockThreadTranscript,
  isThreadTranscriptTooLargeError,
  type ThreadTranscriptTooLargeError,
} from "./paddockTranscript.ts";
import type { AtomCommand } from "./state/runtime.ts";

interface ThreadCommandInput<I> {
  readonly environmentId: EnvironmentId;
  readonly input: { readonly threadId: ThreadId } & I;
}

export class PaddockSessionError extends Schema.TaggedError<PaddockSessionError>()(
  "PaddockSessionError",
  { message: Schema.String, cause: Schema.Defect() },
) {}

export function toPaddockSessionError(cause: unknown): PaddockSessionError {
  return new PaddockSessionError({
    message: cause instanceof Error ? cause.message : String(cause),
    cause,
  });
}

interface SessionAccess {
  readonly scopeFor: (target: {
    readonly sessionId: string;
  }) => { readonly environmentId: EnvironmentId } | null;
}

function requireSession(access: SessionAccess, environmentId: EnvironmentId, sessionId: string) {
  if (access.scopeFor({ sessionId })?.environmentId !== environmentId)
    throw new Error("This session is not available on this server.");
}

/**
 * Thread actions on Paddock sessions: attributes through `ses.update`, delete through
 * `ses.delete`, the transcript from `ses.history`. `client` returns the signed-in user's client.
 */
export function createPaddockThreadCommands(
  input: SessionAccess & { readonly client: () => PaddockClient },
) {
  const metadataCommand = <I = object>(
    label: string,
    patch: (command: I, now: string) => SessionMetadataPatch | null,
  ): AtomCommand<ThreadCommandInput<I>, Session, PaddockSessionError> => ({
    label: `paddock:thread:${label}`,
    run: (_registry, { environmentId, input: command }) =>
      DateTime.now.pipe(
        Effect.flatMap((now) => {
          const metadata = patch(command, DateTime.formatIso(now));
          return metadata === null
            ? Effect.fail(toPaddockSessionError(new Error("That is not a pull request link.")))
            : Effect.tryPromise({
                try: (signal) => {
                  requireSession(input, environmentId, command.threadId);
                  return input.client().session(command.threadId).update({ metadata }, { signal });
                },
                catch: toPaddockSessionError,
              });
        }),
      ),
  });

  return {
    rename: metadataCommand<{ readonly title: string }>("rename", ({ title }) =>
      sessionMetadataPatch.rename(title),
    ),
    archive: metadataCommand("archive", (_command, now) => sessionMetadataPatch.archive(now)),
    unarchive: metadataCommand("unarchive", (_command, now) => sessionMetadataPatch.unarchive(now)),
    settle: metadataCommand("settle", (_command, now) => sessionMetadataPatch.settle(now)),
    unsettle: metadataCommand("unsettle", (_command, now) => sessionMetadataPatch.unsettle(now)),
    snooze: metadataCommand<{ readonly snoozedUntil: string }>("snooze", ({ snoozedUntil }) =>
      sessionMetadataPatch.snooze(snoozedUntil),
    ),
    unsnooze: metadataCommand("unsnooze", (_command, now) => sessionMetadataPatch.unsnooze(now)),
    pin: metadataCommand<{ readonly orderKey?: string }>("pin", ({ orderKey }, now) =>
      sessionMetadataPatch.pin(now, orderKey ?? null),
    ),
    unpin: metadataCommand("unpin", (_command, now) => sessionMetadataPatch.unpin(now)),
    reorderPin: metadataCommand<{ readonly orderKey: string }>("reorder-pin", ({ orderKey }) =>
      sessionMetadataPatch.reorderPin(orderKey),
    ),
    reorderActive: metadataCommand<{ readonly orderKey: string }>(
      "reorder-active",
      ({ orderKey }) => sessionMetadataPatch.reorderActive(orderKey),
    ),
    setAutoSettle: metadataCommand<{ readonly enabled: boolean }>(
      "set-auto-settle",
      ({ enabled }, now) => sessionMetadataPatch.setAutoSettle(enabled, now),
    ),
    linkPullRequest: metadataCommand<{
      readonly url: string;
      readonly source?: "manual" | "created";
    }>("link-pull-request", ({ url, source }, now) =>
      sessionMetadataPatch.linkPullRequest(url, source ?? "manual", now),
    ),
    replacePullRequest: metadataCommand<{ readonly key: string; readonly url: string }>(
      "replace-pull-request",
      ({ key, url }, now) => sessionMetadataPatch.replacePullRequest(key, url, now),
    ),
    unlinkPullRequest: metadataCommand<{ readonly key: string }>("unlink-pull-request", ({ key }) =>
      sessionMetadataPatch.unlinkPullRequest(key),
    ),
    setBranch: metadataCommand<{ readonly branch: string | null }>("set-branch", ({ branch }) =>
      sessionMetadataPatch.branch(branch),
    ),
    delete: {
      label: "paddock:thread:delete",
      run: (_registry, { environmentId, input: command }) =>
        Effect.tryPromise({
          try: (signal) => {
            requireSession(input, environmentId, command.threadId);
            return input.client().session(command.threadId).delete({ signal });
          },
          catch: toPaddockSessionError,
        }),
    } satisfies AtomCommand<ThreadCommandInput<object>, void, PaddockSessionError>,
    transcript: {
      label: "paddock:thread:transcript",
      run: (_registry, { environmentId, input: command }) =>
        Effect.tryPromise({
          try: (signal) => {
            requireSession(input, environmentId, command.threadId);
            return readPaddockThreadTranscript(input.client(), command.threadId, signal);
          },
          catch: (cause) =>
            isThreadTranscriptTooLargeError(cause) ? cause : toPaddockSessionError(cause),
        }),
    } satisfies AtomCommand<
      ThreadCommandInput<object>,
      OrchestrationV2ThreadTranscript,
      PaddockSessionError | ThreadTranscriptTooLargeError
    >,
  };
}

export type PaddockThreadCommands = ReturnType<typeof createPaddockThreadCommands>;

export function createPaddockTitleRegeneration(
  input: SessionAccess & {
    readonly regenerate: (
      sessionId: string,
      signal: AbortSignal,
    ) => Promise<{ readonly title: string }>;
  },
): AtomCommand<
  ThreadCommandInput<{ readonly currentTitle: string }>,
  ThreadTitleRegenerationOutcome,
  PaddockSessionError
> {
  return {
    label: "paddock:thread:regenerate-title",
    run: (_registry, { environmentId, input: command }) =>
      Effect.tryPromise({
        try: (signal) => {
          requireSession(input, environmentId, command.threadId);
          return input.regenerate(command.threadId, signal);
        },
        catch: toPaddockSessionError,
      }).pipe(
        Effect.map(({ title }) => ({
          status: title === command.currentTitle ? "unchanged" : "renamed",
        })),
      ),
  };
}
