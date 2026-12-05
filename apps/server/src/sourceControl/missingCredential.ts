import * as Cause from "effect/Cause";

/** How deep a chain of wrapped `cause`s is followed. */
const MAX_DEPTH = 8;

/** The GitHub CLI's missing-credential error, or a provider error carrying it. */
function isMissingCredentialError(error: unknown, depth = 0): boolean {
  if (depth > MAX_DEPTH || typeof error !== "object" || error === null) return false;
  const fields = error as {
    readonly _tag?: unknown;
    readonly reason?: unknown;
    readonly provider?: unknown;
    readonly cause?: unknown;
  };
  if (fields._tag === "GitHubCliMissingError") return true;
  if (fields.reason === "missing-tool" && fields.provider === "github") return true;
  return isMissingCredentialError(fields.cause, depth + 1);
}

/**
 * Whether a source-control failure is only that no GitHub credential is set up: every
 * non-interrupt reason is a failure (no defect) of that kind. That is the normal state of a server
 * without one (every Padcode server), so lookups that fail for it log at debug.
 */
export function isMissingGitHubCredential(cause: Cause.Cause<unknown>): boolean {
  const reasons = cause.reasons.filter((reason) => !Cause.isInterruptReason(reason));
  return (
    reasons.length > 0 &&
    reasons.every((reason) => Cause.isFailReason(reason) && isMissingCredentialError(reason.error))
  );
}
