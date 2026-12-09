import type { AgentSecretInput } from "@paddockai/server";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as SqlClient from "effect/sql/SqlClient";

import { ApiConfig, type GitHubConfig } from "../config.ts";
import type { GitHubStatus } from "../contract/github.ts";
import { decrypt, deriveKey, encrypt } from "../crypto.ts";
import * as Events from "../events.ts";
import { ApiError } from "../http.ts";
import { call, listPadcodeAgents, type UserPaddock } from "../paddock.ts";

export const GITHUB_TOKEN_SECRET = "GITHUB_TOKEN";

/**
 * Paddock adds the token to the sandbox's requests to these hosts outside the VM; inside, the
 * agent sees a placeholder. git over HTTPS uses basic auth with GitHub's token username.
 */
const SECRET_HOSTS: NonNullable<AgentSecretInput["hosts"]> = [
  { host: "github.com", auth: "basic", username: "x-access-token" },
  { host: "api.github.com" },
];

export const agentSecret = (token: string): AgentSecretInput => ({
  value: token,
  hosts: SECRET_HOSTS.map((host) => ({ ...host })),
});

export const disabled = new ApiError({
  status: 404,
  code: "github_disabled",
  message: "GitHub is not set up on this server",
});

export const tokenKey = (github: GitHubConfig) =>
  deriveKey(Redacted.value(github.tokenSecret), "padcode-github-token");

export const accountAad = (userId: string) => `github_accounts:${userId}`;

export const githubConfig = Effect.gen(function* () {
  const config = yield* ApiConfig;
  return Option.getOrUndefined(config.github);
});

export interface Account {
  readonly login: string;
  readonly token: Redacted.Redacted<string>;
  readonly needsReconnect: boolean;
}

export const readAccount = Effect.fn("GitHub.readAccount")(function* (
  github: GitHubConfig,
  userId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    readonly login: string;
    readonly token_ciphertext: Uint8Array;
    readonly needs_reconnect: boolean;
  }>`
    SELECT login, token_ciphertext, needs_reconnect FROM github_accounts WHERE user_id = ${userId}
  `.pipe(Effect.orDie);
  if (row === undefined) return undefined;
  const token = yield* Effect.try({
    try: () => decrypt(tokenKey(github), row.token_ciphertext, accountAad(userId)),
    catch: () => undefined,
  }).pipe(Effect.option);
  if (Option.isNone(token)) {
    yield* Effect.logWarning("stored GitHub token cannot be decrypted", { userId });
    return undefined;
  }
  return {
    login: row.login,
    token: Redacted.make(token.value),
    needsReconnect: row.needs_reconnect,
  } satisfies Account;
});

export const statusOf = (account: Account | undefined): GitHubStatus => ({
  enabled: true,
  connected: account !== undefined,
  login: account?.login ?? null,
  needsReconnect: account?.needsReconnect ?? false,
});

/** The secrets a new Padcode agent of the user starts with: the GitHub token when connected. */
export const agentSecrets = Effect.fn("GitHub.agentSecrets")(function* (userId: string) {
  const github = yield* githubConfig;
  if (github === undefined) return undefined;
  const account = yield* readAccount(github, userId);
  if (account === undefined) return undefined;
  return { [GITHUB_TOKEN_SECRET]: agentSecret(Redacted.value(account.token)) };
});

export const saveAccount = Effect.fn("GitHub.saveAccount")(function* (
  github: GitHubConfig,
  userId: string,
  account: {
    readonly githubId: number;
    readonly login: string;
    readonly scopes: string;
    readonly token: string;
  },
) {
  const sql = yield* SqlClient.SqlClient;
  const ciphertext = encrypt(tokenKey(github), account.token, accountAad(userId));
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`
        INSERT INTO github_accounts (user_id, github_id, login, scopes, token_ciphertext)
        VALUES (${userId}, ${account.githubId}, ${account.login}, ${account.scopes}, ${ciphertext})
        ON CONFLICT (user_id) DO UPDATE
          SET github_id = EXCLUDED.github_id, login = EXCLUDED.login, scopes = EXCLUDED.scopes,
            token_ciphertext = EXCLUDED.token_ciphertext, needs_reconnect = false,
            sweep_at = now(), updated_at = now()
      `;
      yield* sql`
        UPDATE github_pull_requests SET retry_at = NULL, failures = 0 WHERE user_id = ${userId}
      `;
      yield* Events.publish(userId, {
        type: "github.changed",
        github: statusOf({
          login: account.login,
          token: Redacted.make(account.token),
          needsReconnect: false,
        }),
      });
    }),
  );
});

export const markNeedsReconnect = Effect.fn("GitHub.markNeedsReconnect")(function* (
  userId: string,
  login: string,
) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const rows = yield* sql`
        UPDATE github_accounts SET needs_reconnect = true, updated_at = now()
        WHERE user_id = ${userId} AND NOT needs_reconnect
        RETURNING user_id
      `;
      if (rows.length === 0) return;
      yield* Events.publish(userId, {
        type: "github.changed",
        github: { enabled: true, connected: true, login, needsReconnect: true },
      });
    }),
  );
});

export const deleteAccount = Effect.fn("GitHub.deleteAccount")(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* sql`DELETE FROM github_pull_requests WHERE user_id = ${userId}`;
      yield* sql`DELETE FROM github_oauth_states WHERE user_id = ${userId}`;
      const rows =
        yield* sql`DELETE FROM github_accounts WHERE user_id = ${userId} RETURNING user_id`;
      if (rows.length === 0) return;
      yield* Events.publish(userId, {
        type: "github.changed",
        github: { enabled: true, connected: false, login: null, needsReconnect: false },
      });
    }),
  );
});

const AGENT_CONCURRENCY = 4;

/**
 * Sets (or, with no token, deletes) `GITHUB_TOKEN` on every Padcode agent of the user. Every
 * agent is tried; the result counts the agents Paddock refused or could not be reached for.
 */
export const syncAgentSecrets = Effect.fn("GitHub.syncAgentSecrets")(function* (
  user: UserPaddock,
  token: string | undefined,
) {
  const agents = yield* listPadcodeAgents(user);
  const results = yield* Effect.forEach(
    agents,
    (agent) =>
      call(async (signal) => {
        const secrets = user.paddock.agent(agent.id).secrets;
        if (token === undefined) await secrets.delete(GITHUB_TOKEN_SECRET, { signal });
        else await secrets.set(GITHUB_TOKEN_SECRET, agentSecret(token), { signal });
      }).pipe(
        Effect.as(true),
        Effect.catchIf(
          (error) => token === undefined && error.status === 404,
          () => Effect.succeed(true),
        ),
        Effect.catch((error) =>
          Effect.logWarning("could not update the agent's GITHUB_TOKEN", {
            agentId: agent.id,
            code: error.code,
          }).pipe(Effect.as(false)),
        ),
      ),
    { concurrency: AGENT_CONCURRENCY },
  );
  return { agents: agents.length, failed: results.filter((ok) => !ok).length };
});
