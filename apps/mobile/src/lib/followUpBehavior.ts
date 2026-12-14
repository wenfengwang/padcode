import { resolveFollowUpDispatch } from "@t3tools/client-runtime/padcode-follow-up-queue";
import type { ActiveTurnComposerAction } from "@t3tools/client-runtime/state/composer-dispatch";

export type FollowUpBehavior = Extract<ActiveTurnComposerAction, "queue" | "steer">;

export const DEFAULT_FOLLOW_UP_BEHAVIOR: FollowUpBehavior = "steer";

/**
 * How one composer send goes out. The send button sends with the user's follow-up setting; its
 * menu names an action, and picking the other one inverts the setting for this message only.
 */
export function resolveComposerFollowUp(input: {
  readonly followUp: ActiveTurnComposerAction | undefined;
  readonly defaultBehavior: FollowUpBehavior;
  readonly running: boolean;
  readonly queued: number;
}): FollowUpBehavior {
  return resolveFollowUpDispatch({
    defaultBehavior: input.defaultBehavior,
    invert: input.followUp !== undefined && input.followUp !== input.defaultBehavior,
    running: input.running,
    queued: input.queued,
  });
}
