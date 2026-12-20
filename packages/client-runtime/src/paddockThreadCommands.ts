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

import type { SessionListUpdate } from "./padcodeReadState.ts";
import {
  sessionListPatch,
  sessionMetadataPatch,
  type SessionMetadataPatch,
} from "./paddockSessions.ts";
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
  const scope = access.scopeFor({ sessionId });
  if (scope?.environmentId !== environmentId)
    throw new Error("This session is not available on this server.");
  return scope;
}

/**
 * Thread actions on Paddock sessions: shared attributes through `ses.update`, the user's own list
 * placement through `list` (their read state), delete through `ses.delete`, the transcript from
 * `ses.history`. `client` returns the signed-in user's client.
 */
export function createPaddockThreadCommands(
  input: SessionAccess & {
    readonly client: () => PaddockClient;
    readonly list: (sessionId: string, update: SessionListUpdate) => Promise<unknown>;
  },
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

  const listCommand = <I = object>(
    label: string,
    patch: (command: I) => SessionListUpdate,
  ): AtomCommand<ThreadCommandInput<I>, void, PaddockSessionError> => ({
    label: `paddock:thread:${label}`,
    run: (_registry, { environmentId, input: command }) =>
      Effect.tryPromise({
        try: async () => {
          requireSession(input, environmentId, command.threadId);
          await input.list(command.threadId, patch(command));
        },
        catch: toPaddockSessionError,
      }),
  });

  return {
    rename: metadataCommand<{ readonly title: string }>("rename", ({ title }) =>
      sessionMetadataPatch.rename(title),
    ),
    archive: metadataCommand("archive", (_command, now) => sessionMetadataPatch.archive(now)),
    unarchive: {
      label: "paddock:thread:unarchive",
      run: (_registry, { environmentId, input: command }) =>
        Effect.tryPromise({
          try: async (signal) => {
            const scope = requireSession(input, environmentId, command.threadId);
            await input.list(command.threadId, sessionListPatch.unarchive());
            // The shared write runs only for the account and server listing that allowed the first.
            if (input.scopeFor({ sessionId: command.threadId }) !== scope)
              throw new Error("This session is not available on this server.");
            return input
              .client()
              .session(command.threadId)
              .update({ metadata: sessionMetadataPatch.unarchive() }, { signal });
          },
          catch: toPaddockSessionError,
        }),
    } satisfies AtomCommand<ThreadCommandInput<object>, Session, PaddockSessionError>,
    settle: listCommand("settle", () => sessionListPatch.settle()),
    unsettle: listCommand("unsettle", () => sessionListPatch.unsettle()),
    snooze: listCommand<{ readonly snoozedUntil: string }>("snooze", ({ snoozedUntil }) =>
      sessionListPatch.snooze(snoozedUntil),
    ),
    unsnooze: listCommand("unsnooze", () => sessionListPatch.unsnooze()),
    pin: listCommand<{ readonly orderKey?: string }>("pin", ({ orderKey }) =>
      sessionListPatch.pin(orderKey ?? null),
    ),
    unpin: listCommand("unpin", () => sessionListPatch.unpin()),
    reorderPin: listCommand<{ readonly orderKey: string }>("reorder-pin", ({ orderKey }) =>
      sessionListPatch.reorderPin(orderKey),
    ),
    reorderActive: listCommand<{ readonly orderKey: string }>("reorder-active", ({ orderKey }) =>
      sessionListPatch.reorderActive(orderKey),
    ),
    setAutoSettle: listCommand<{ readonly enabled: boolean }>("set-auto-settle", ({ enabled }) =>
      sessionListPatch.setAutoSettle(enabled),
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
