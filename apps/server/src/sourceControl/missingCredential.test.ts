import { expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";

import { isMissingGitHubCredential } from "./missingCredential.ts";

// The GitHub provider's error, as it reaches the lookups (the package does not export it).
class GitHubCliMissingError extends Schema.TaggedError<GitHubCliMissingError>()(
  "GitHubCliMissingError",
  { host: Schema.String },
) {}

it("tells a missing GitHub credential apart from other failures", () => {
  const missing = Cause.fail(new GitHubCliMissingError({ host: "github.com" }));
  expect(isMissingGitHubCredential(missing)).toBe(true);
  expect(isMissingGitHubCredential(Cause.fail(new Error("rate limited")))).toBe(false);
});
