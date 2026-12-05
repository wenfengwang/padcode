import * as Cause from "effect/Cause";

/**
 * Whether a source-control failure is only that no GitHub credential is set up. That is the normal
 * state of a server without one (every Padcode server), so lookups that fail for it log at debug
 * instead of warning on every refresh.
 */
export const isMissingGitHubCredential = (cause: Cause.Cause<unknown>): boolean =>
  Cause.pretty(cause).includes("GitHubCliMissingError");
