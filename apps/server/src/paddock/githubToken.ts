/**
 * The GitHub token saved in Settings (Source control, github.com) is also each Paddock agent's own
 * GITHUB_TOKEN: Paddock adds it to the sandbox's HTTPS requests to github.com and api.github.com
 * outside the VM, so git push works there while the sandbox only sees a placeholder.
 */
import { requireSettingsSecretLiteral, type ServerSettings as Settings } from "@t3tools/contracts";
import { paddockApi, paddockEnvironment } from "@t3tools/provider-paddock/sandbox";
import { applyGitHubToken, type GitHubTokenOutcome } from "@t3tools/provider-paddock/template";
import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";
import * as GitHubSourceControl from "@t3tools/source-control-github/shared/definition";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";

const GITHUB_HOST = "github.com";

export class PaddockGitHubTokenError extends Schema.TaggedError<PaddockGitHubTokenError>()(
  "PaddockGitHubTokenError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    const cause = this.cause as { message?: unknown } | undefined;
    return `Could not update the Paddock agents' GitHub token${typeof cause?.message === "string" ? `: ${cause.message}` : ""}.`;
  }
}

/** Agents this app created, by the metadata it gives them. */
const isPadcodeAgent = (metadata: Record<string, unknown>) => metadata.app === "paddock-code";

/**
 * The saved github.com token, or null when there is none or the host is turned off. A token kept in
 * a secret provider is not read here and fails, so it never clears the agents' token either.
 */
const githubTokenOf = (settings: Settings) => {
  const github = readSourceControlHostSettings(
    GitHubSourceControl.settings,
    settings.sourceControlHosts[GitHubSourceControl.definition.kind],
  );
  if (github.hosts[GITHUB_HOST]?.enabled === false) return Effect.succeed(null);
  return requireSettingsSecretLiteral(github.tokens[GITHUB_HOST], settings.secretProviders).pipe(
    Effect.map((token) => token.trim() || null),
  );
};

/** The saved github.com token now, or undefined when there is none or it cannot be read. */
export const readSavedGitHubToken = Effect.gen(function* () {
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
  return (yield* githubTokenOf(settings)) ?? undefined;
}).pipe(
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not read the saved GitHub token", cause).pipe(Effect.as(undefined)),
  ),
);

const applyToAgents = Effect.fn("PaddockGitHubToken.apply")(function* (token: string | null) {
  const outcomes = yield* Effect.tryPromise({
    try: async () => {
      const api = paddockApi();
      const result: Record<GitHubTokenOutcome | "failed", number> = {
        set: 0,
        cleared: 0,
        unmanaged: 0,
        failed: 0,
      };
      let firstFailure: unknown;
      for await (const agent of api.agents.list({ limit: 50 })) {
        if (!isPadcodeAgent(agent.metadata)) continue;
        try {
          result[await applyGitHubToken(api, agent.id, token ?? undefined)] += 1;
        } catch (error) {
          result.failed += 1;
          firstFailure ??= error;
        }
      }
      if (firstFailure !== undefined) throw firstFailure;
      return result;
    },
    catch: (cause) => new PaddockGitHubTokenError({ cause }),
  });
  yield* Effect.logInfo("Paddock agents' GitHub token updated", outcomes);
  if (outcomes.unmanaged > 0) {
    yield* Effect.logWarning(
      "Some Paddock agents predate Padcode's template; git push from them needs a new agent",
      { unmanaged: outcomes.unmanaged },
    );
  }
});

/**
 * Applies the saved token to every Padcode agent at start and after each change of it. A failed
 * apply is retried a few times, then again on the next settings change.
 */
export const runPaddockGitHubTokenSync = Effect.gen(function* () {
  if (!paddockEnvironment()) return;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const changes = yield* settingsService.subscribeChanges;
  let applied: string | null | undefined;
  const sync = (settings: Settings) =>
    githubTokenOf(settings).pipe(
      Effect.flatMap((token) =>
        token === applied
          ? Effect.void
          : applyToAgents(token).pipe(
              Effect.retry({ times: 4, schedule: Schedule.exponential("2 seconds") }),
              Effect.tap(() => Effect.sync(() => (applied = token))),
            ),
      ),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not update the Paddock agents' GitHub token", cause),
      ),
    );
  yield* sync(yield* settingsService.getSettings);
  yield* Stream.runForEach(changes, sync);
}).pipe(Effect.scoped);
