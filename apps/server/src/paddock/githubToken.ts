/**
 * The GitHub token saved in Settings (Source control, github.com) is also the Padcode agents' own
 * GITHUB_TOKEN: Paddock adds it to the sandbox's HTTPS requests to github.com and api.github.com
 * outside the VM, so git push works there while the sandbox only sees a placeholder.
 */
import { requireSettingsSecretLiteral } from "@t3tools/contracts";
import { paddockApi } from "@t3tools/provider-paddock/sandbox";
import { applyGitHubToken } from "@t3tools/provider-paddock/template";
import * as SecretResolver from "@t3tools/secret-provider-core/server/SecretResolver";
import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";
import * as GitHubSourceControl from "@t3tools/source-control-github/shared/definition";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerSettings from "../serverSettings.ts";
import { resolveSourceControlHostSecrets } from "../sourceControl/sourceControlHostSecrets.ts";

const GITHUB_HOST = "github.com";

export class PaddockGitHubTokenError extends Schema.TaggedError<PaddockGitHubTokenError>()(
  "PaddockGitHubTokenError",
  { agentId: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Could not set the GitHub token of Paddock agent ${this.agentId}.`;
  }
}

/**
 * The saved github.com token, or null when there is none or the host is turned off. Fails when the
 * settings or a secret provider cannot be read: the token is then unknown, never "removed".
 */
export const readSavedGitHubToken = Effect.gen(function* () {
  const settings = yield* (yield* ServerSettings.ServerSettingsService).getSettings;
  // As T3's own GitHub credentials read it: a secret provider reference resolved first.
  const hosts = yield* resolveSourceControlHostSecrets(
    yield* SecretResolver.SecretResolver,
    settings.sourceControlHosts,
    GitHubSourceControl.definition.kind,
  );
  const github = readSourceControlHostSettings(
    GitHubSourceControl.settings,
    hosts[GitHubSourceControl.definition.kind],
  );
  if (github.hosts[GITHUB_HOST]?.enabled === false) return null;
  const token = yield* requireSettingsSecretLiteral(
    github.tokens[GITHUB_HOST],
    settings.secretProviders,
  );
  return token.trim() || null;
});

const isTransient = (error: PaddockGitHubTokenError) => {
  const cause = error.cause as { status?: unknown; code?: unknown } | undefined;
  return typeof cause?.status !== "number" || cause.status >= 500 || cause.code === "rate_limited";
};

/** Sets `token` (or no token, for null) on the agent, retrying only transient failures. */
const applyAgentGitHubToken = Effect.fn("PaddockGitHubToken.apply")(function* (
  agentId: string,
  token: string | null,
) {
  const outcome = yield* Effect.tryPromise({
    try: () => applyGitHubToken(paddockApi(), agentId, token ?? undefined),
    catch: (cause) => new PaddockGitHubTokenError({ agentId, cause }),
  }).pipe(
    Effect.retry({ times: 3, schedule: Schedule.exponential("2 seconds"), while: isTransient }),
  );
  if (outcome === "unmanaged") {
    yield* Effect.logWarning(
      "The Paddock agent is not on Padcode's template, so it cannot use a GitHub token",
      { agentId },
    );
  }
  return outcome;
});

let latestToken: string | null | undefined;

/** The saved token as the last sync read it (null for none), or undefined before the first read. */
export const latestSavedGitHubToken = (): string | null | undefined => latestToken;

/**
 * Keeps each listed agent's token equal to the saved one: at start, then after each settings
 * change that changes it. The agents are listed again on every pass, so a repository added later
 * is covered too. A change only triggers a fresh read, so an unreadable token leaves the agents
 * as they are.
 */
export const runPaddockGitHubTokenSync = Effect.fn("PaddockGitHubToken.sync")(function* <E, R>(
  listAgents: Effect.Effect<ReadonlyArray<string>, E, R>,
) {
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const changes = yield* settingsService.subscribeChanges;
  const applied = new Map<string, string | null>();
  const syncAgent = (agentId: string, token: string | null) =>
    applied.has(agentId) && applied.get(agentId) === token
      ? Effect.void
      : // A refusal (such as InstaBox's) is final for this token; only a transient failure is
        // retried on the next settings change.
        applyAgentGitHubToken(agentId, token).pipe(
          Effect.tapError((error) =>
            Effect.sync(() => {
              if (!isTransient(error)) applied.set(agentId, token);
            }),
          ),
          Effect.tap(() => Effect.sync(() => applied.set(agentId, token))),
          Effect.catchCause((cause) =>
            Effect.logWarning("Could not update the Paddock agent's GitHub token", {
              agentId,
              cause,
            }),
          ),
        );
  const sync = Effect.gen(function* () {
    const token = yield* readSavedGitHubToken;
    latestToken = token;
    const agentIds = yield* listAgents;
    yield* Effect.forEach(agentIds, (agentId) => syncAgent(agentId, token), { discard: true });
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("Could not update the Paddock agents' GitHub token", { cause }),
    ),
  );
  yield* sync;
  yield* Stream.runForEach(changes, () => sync);
}, Effect.scoped);
