import { SourceControlProviderError, SourceControlProviderKind } from "@t3tools/contracts";
import { PullRequestProviderError } from "@t3tools/source-control-core/server/PullRequestProvider";
import { expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";

import { isMissingGitHubCredential } from "./missingCredential.ts";

// The GitHub provider's error, as it reaches the lookups (the package does not export it).
class GitHubCliMissingError extends Schema.TaggedError<GitHubCliMissingError>()(
  "GitHubCliMissingError",
  { host: Schema.String },
) {}

const missing = new GitHubCliMissingError({ host: "github.com" });
const wrapped = new SourceControlProviderError({
  provider: SourceControlProviderKind.make("github"),
  operation: "listChangeRequests",
  cwd: "/sandboxes/agt_1/home/user/workspace/repo",
  detail: "No GitHub credential on the server.",
  cause: missing,
});

it("recognizes a missing GitHub credential, bare or wrapped", () => {
  expect(isMissingGitHubCredential(Cause.fail(missing))).toBe(true);
  expect(isMissingGitHubCredential(Cause.fail(wrapped))).toBe(true);
  const provider = new PullRequestProviderError({
    provider: SourceControlProviderKind.make("github"),
    operation: "list",
    reason: "missing-tool",
    detail: "No GitHub credential.",
  });
  expect(isMissingGitHubCredential(Cause.fail(provider))).toBe(true);
});

it("does not treat any other failure, a defect, or a mixed cause as one", () => {
  expect(isMissingGitHubCredential(Cause.fail(new Error("rate limited")))).toBe(false);
  expect(isMissingGitHubCredential(Cause.die(missing))).toBe(false);
  expect(
    isMissingGitHubCredential(
      Cause.combine(Cause.fail(wrapped), Cause.fail(new Error("rate limited"))),
    ),
  ).toBe(false);
  expect(isMissingGitHubCredential(Cause.empty)).toBe(false);
});
