import type { Session } from "@paddockai/client";
import {
  sessionMetadataPatch,
  type SessionMetadataPatch,
} from "@t3tools/client-runtime/paddock-sessions";
import type { AtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { deleteSession } from "../padcodeApi";
import { readPaddockClient } from "./paddockClient";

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

function metadataCommand<I = object>(
  label: string,
  patch: (input: I, now: string) => SessionMetadataPatch,
): AtomCommand<ThreadCommandInput<I>, Session, PaddockSessionError> {
  return {
    label: `paddock:thread:${label}`,
    run: (_registry, { input }) =>
      DateTime.now.pipe(
        Effect.flatMap((now) =>
          Effect.tryPromise({
            try: (signal) =>
              readPaddockClient()
                .session(input.threadId)
                .update({ metadata: patch(input, DateTime.formatIso(now)) }, { signal }),
            catch: toPaddockSessionError,
          }),
        ),
      ),
  };
}

/** Thread actions on Paddock sessions: attributes through `ses.update`, delete through the Padcode API until paddock#520. */
export const paddockThreadCommands = {
  rename: metadataCommand<{ readonly title: string }>("rename", ({ title }) =>
    sessionMetadataPatch.rename(title),
  ),
  archive: metadataCommand("archive", sessionMetadataPatch.archive),
  unarchive: metadataCommand("unarchive", sessionMetadataPatch.unarchive),
  settle: metadataCommand("settle", (_input, now) => sessionMetadataPatch.settle(now)),
  unsettle: metadataCommand("unsettle", sessionMetadataPatch.unsettle),
  snooze: metadataCommand<{ readonly snoozedUntil: string }>("snooze", ({ snoozedUntil }) =>
    sessionMetadataPatch.snooze(snoozedUntil),
  ),
  unsnooze: metadataCommand("unsnooze", sessionMetadataPatch.unsnooze),
  pin: metadataCommand<{ readonly orderKey?: string }>("pin", ({ orderKey }, now) =>
    sessionMetadataPatch.pin(now, orderKey ?? null),
  ),
  unpin: metadataCommand("unpin", sessionMetadataPatch.unpin),
  reorderPin: metadataCommand<{ readonly orderKey: string }>("reorder-pin", ({ orderKey }) =>
    sessionMetadataPatch.reorderPin(orderKey),
  ),
  reorderActive: metadataCommand<{ readonly orderKey: string }>("reorder-active", ({ orderKey }) =>
    sessionMetadataPatch.reorderActive(orderKey),
  ),
  delete: {
    label: "paddock:thread:delete",
    run: (_registry, { input }) =>
      Effect.tryPromise({ try: () => deleteSession(input.threadId), catch: toPaddockSessionError }),
  } satisfies AtomCommand<ThreadCommandInput<object>, void, PaddockSessionError>,
};
