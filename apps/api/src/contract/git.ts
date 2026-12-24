import * as Schema from "effect/Schema";

export const GIT_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" };

const failures = [
  [/not a git repository/i, "not_a_repository"],
  [
    /Authentication failed|could not read Username|terminal prompts disabled/i,
    "authentication_failed",
  ],
  [
    /non-fast-forward|\[rejected\].*fetch first|Updates were rejected/i,
    "push_rejected_non_fast_forward",
  ],
  [/\[remote rejected\]|pre-receive hook declined/i, "push_rejected_by_remote"],
  [/Could not resolve host|unable to access|Connection (refused|timed out)/i, "remote_unreachable"],
  [/a branch named .* already exists/i, "branch_already_exists"],
  [/is already (checked out|used by worktree)/i, "branch_checked_out_in_worktree"],
  [
    /did not match any|invalid reference|unknown revision|not a valid object name/i,
    "ref_not_found",
  ],
] as const;

export const gitFailureReason = (stderr: string) =>
  failures.find(([pattern]) => pattern.test(stderr))?.[1];

const ref = Schema.String.check(
  Schema.isPattern(/^[^\s:\0-][^\s:\0]*$/),
  Schema.isMaxLength(64 * 1024 - "HEAD:refs/heads/".length),
);

export const GitPushRequest = Schema.Struct({
  cwd: Schema.String.check(Schema.isMaxLength(4096)),
  upstream: Schema.optionalKey(Schema.Struct({ remote: ref, branch: ref })),
});
export type GitPushRequest = typeof GitPushRequest.Type;

export const GitPushEvent = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("hook_started"), hookName: Schema.Literal("pre-push") }),
  Schema.Struct({
    kind: Schema.Literal("hook_finished"),
    hookName: Schema.Literal("pre-push"),
    exitCode: Schema.NullOr(Schema.Int),
    durationMs: Schema.NullOr(Schema.Int),
  }),
  Schema.Struct({
    kind: Schema.Literal("exit"),
    exitCode: Schema.NullOr(Schema.Int),
    signal: Schema.NullOr(Schema.Literal("SIGKILL")),
    reason: Schema.optionalKey(Schema.Literals(failures.map(([, reason]) => reason))),
  }),
]);
export type GitPushEvent = typeof GitPushEvent.Type;
