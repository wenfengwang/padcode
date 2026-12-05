// @effect-diagnostics nodeBuiltinImport:off -- one synchronous HMAC for the agent id seed.
import * as NodeCrypto from "node:crypto";

/**
 * Idempotent start-up bootstrap: PADDOCK_API_KEY adds the `paddock-<harness>` instance and disables
 * the local Codex and Claude instances; PADDOCK_BOOTSTRAP_REPO also adopts or creates its agent,
 * clones the repository into /home/user/workspace/<repo> in the sandbox, and creates the project.
 * The agent is on Padcode's template with the GitHub token saved in Settings (see githubToken.ts).
 */
import {
  CommandId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts";
import {
  deriveAgentId,
  deriveId,
  paddockApi,
  paddockEnvironment,
  toSandboxVirtualPath,
} from "@t3tools/provider-paddock/sandbox";
import { createPadcodeAgent } from "@t3tools/provider-paddock/template";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  applyAgentGitHubToken,
  readSavedGitHubToken,
  runPaddockGitHubTokenSync,
} from "./githubToken.ts";

export class PaddockBootstrapError extends Schema.TaggedError<PaddockBootstrapError>()(
  "PaddockBootstrapError",
  { step: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    const cause = this.cause as { message?: unknown } | undefined;
    return `Paddock bootstrap failed to ${this.step}${typeof cause?.message === "string" ? `: ${cause.message}` : ""}.`;
  }
}

const attempt = <A>(step: string, run: () => Promise<A>) =>
  Effect.tryPromise({ try: run, catch: (cause) => new PaddockBootstrapError({ step, cause }) });

/** The repository's folder name: https://github.com/o/Hello-World.git -> Hello-World. */
function repoFolderName(repoUrl: string): string {
  const last =
    repoUrl
      .replace(/[?#].*$/, "")
      .replace(/\/+$/, "")
      .split(/[/:]/)
      .pop() ?? "repo";
  const name = last.replace(/\.git$/, "").replace(/[^A-Za-z0-9._-]/g, "-");
  return name && name !== "." && name !== ".." ? name : "repo";
}

/** The daemon's WorkDir in a Paddock sandbox: the files API root and the default exec cwd. */
const SANDBOX_WORKSPACE = "/home/user/workspace";

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** Answers `get` with GITHUB_TOKEN, which in the sandbox holds Paddock's placeholder, not the token. */
const GIT_CREDENTIAL_HELPER =
  '!f() { test "$1" = get && test -n "$GITHUB_TOKEN" && printf "username=x-access-token\\npassword=%s\\n" "$GITHUB_TOKEN"; }; f';

export interface PaddockBootstrapConfig {
  readonly harness: string;
  readonly repoUrl: string | undefined;
  /** The user's Paddock project when the Padcode router started this server. */
  readonly projectId: string | undefined;
  /**
   * Under the Padcode router: the key the agent id seed is keyed by, derived by the router per
   * user (64 hex characters), so the id survives losing this data directory.
   */
  readonly agentIdKey: Uint8Array | undefined;
  readonly instanceId: ProviderInstanceId;
}

export function paddockBootstrapConfig(
  env: Record<string, string | undefined> = process.env,
): PaddockBootstrapConfig | undefined {
  if (!paddockEnvironment(env)) return undefined;
  const harness = env.PADDOCK_HARNESS?.trim() || "claude-code";
  const short = harness === "claude-code" ? "claude" : harness;
  return {
    harness,
    repoUrl: env.PADDOCK_BOOTSTRAP_REPO?.trim() || undefined,
    projectId: env.PADDOCK_PROJECT_ID?.trim() || undefined,
    agentIdKey: /^[0-9a-f]{64}$/i.test(env.PADDOCK_AGENT_ID_KEY?.trim() ?? "")
      ? Uint8Array.from(Buffer.from(env.PADDOCK_AGENT_ID_KEY!.trim(), "hex"))
      : undefined,
    instanceId: ProviderInstanceId.make(`paddock-${short}`),
  };
}

/** Writes the Paddock provider instance and turns off the default instances this host cannot run. */
export const ensureProviderInstance = Effect.fn("PaddockBootstrap.ensureProviderInstance")(
  function* (config: PaddockBootstrapConfig) {
    const settingsService = yield* ServerSettings.ServerSettingsService;
    const settings = yield* settingsService.getSettings;
    const current = settings.providerInstances ?? {};
    const wanted: Record<string, ProviderInstanceConfig> = {
      [config.instanceId]: {
        ...current[config.instanceId],
        driver: ProviderDriverKind.make("paddock"),
        enabled: true,
        config: { enabled: true, harness: config.harness },
      },
    };
    for (const id of ["codex", "claudeAgent"]) {
      const instanceId = ProviderInstanceId.make(id);
      wanted[instanceId] = {
        ...current[instanceId],
        driver: current[instanceId]?.driver ?? ProviderDriverKind.make(id),
        enabled: false,
      };
    }
    const changed = Object.entries(wanted).some(
      ([id, value]) => JSON.stringify(current[id as ProviderInstanceId]) !== JSON.stringify(value),
    );
    const defaultSelection = settings.defaultModelSelection;
    const needsDefault = !defaultSelection || defaultSelection.instanceId !== config.instanceId;
    // Commit messages, PR text and branch names run on the Paddock instance: the default text
    // generator (Codex) is not on this host, and only built-in drivers are automatic fallbacks.
    const needsTextGeneration =
      settings.textGenerationModelSelection?.instanceId !== config.instanceId;
    if (!changed && !needsDefault && !needsTextGeneration) return;
    yield* settingsService.updateSettings({
      ...(changed ? { providerInstances: { ...current, ...wanted } } : {}),
      ...(needsDefault
        ? { defaultModelSelection: { instanceId: config.instanceId, model: "claude-sonnet" } }
        : {}),
      ...(needsTextGeneration
        ? { textGenerationModelSelection: { instanceId: config.instanceId, model: "claude-haiku" } }
        : {}),
    } as never);
    yield* Effect.logInfo("Paddock provider instance configured", {
      instanceId: config.instanceId,
    });
  },
);

/**
 * The agent that holds the checkout of `repoUrl`. Agents made before Padcode's template are bare
 * and can never take one, and an agent id is never reused, so this seed is new with the template.
 */
const checkoutAgentSeed = (repoUrl: string) => `${repoUrl}#padcode-template`;

/**
 * The saved GitHub token: null for none, undefined when it cannot be read, so a locked secret
 * provider neither creates the agent with a stale token nor clears the agent's token.
 */
const savedGitHubToken = readSavedGitHubToken.pipe(
  Effect.catchCause((cause) =>
    Effect.logWarning("Could not read the saved GitHub token", cause).pipe(Effect.as(undefined)),
  ),
);

const refusedBinding = (error: PaddockBootstrapError) => {
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return code === "unsupported" || code === "invalid_request";
};

/**
 * What the checkout's agent id is derived from. Agent ids are chosen by the client, so under the
 * Padcode router (one Paddock project per user) the seed is keyed by a random secret of this data
 * directory: two users' checkouts of one repository differ, and nobody can predict, and so take,
 * another user's id. Without a project it is the repository URL, as it always was.
 */
export function agentIdSeed(
  repoUrl: string,
  project: { readonly id: string; readonly key: Uint8Array } | undefined,
): string {
  if (!project) return repoUrl;
  const mac = NodeCrypto.createHmac("sha256", project.key)
    .update(`${project.id}\n${repoUrl}`)
    .digest("hex");
  return `project:${mac}`;
}

/**
 * The checkout agent's id. With a project it is keyed by the router's per-user key, or (without
 * one) by a random secret of this data directory.
 */
const checkoutAgentId = Effect.fn("PaddockBootstrap.checkoutAgentId")(function* (repoUrl: string) {
  const config = paddockBootstrapConfig();
  const projectId = config?.projectId;
  if (projectId === undefined)
    return deriveAgentId(agentIdSeed(checkoutAgentSeed(repoUrl), undefined));
  if (config?.agentIdKey !== undefined) {
    return deriveAgentId(
      agentIdSeed(checkoutAgentSeed(repoUrl), { id: projectId, key: config.agentIdKey }),
    );
  }
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const key = yield* secrets
    .getOrCreateRandom("paddock-agent-id-seed", 32)
    .pipe(
      Effect.mapError(
        (cause) => new PaddockBootstrapError({ step: "read the agent id seed", cause }),
      ),
    );
  return deriveAgentId(agentIdSeed(checkoutAgentSeed(repoUrl), { id: projectId, key }));
});

/** Creates or adopts the checkout's agent and clones the repository into its sandbox. */
const ensureCheckout = Effect.fn("PaddockBootstrap.ensureCheckout")(function* (
  repoUrl: string,
  githubToken: string | null | undefined,
) {
  const api = paddockApi();
  const agentId = yield* checkoutAgentId(repoUrl);
  const existing = yield* attempt("read the agent", () =>
    api.agents.get(agentId).catch((cause: { code?: string }) => {
      if (cause?.code === "not_found") return undefined;
      throw cause;
    }),
  );
  const request = { id: agentId, metadata: { app: "paddock-code", repo: repoUrl } };
  if (!existing) {
    yield* attempt("create the agent", () =>
      createPadcodeAgent(api, request, githubToken ?? undefined),
    ).pipe(
      // A deployment that cannot bind secrets (InstaBox) or a value Paddock refuses still gets its
      // checkout, on the plain version.
      Effect.catchIf(
        (error) => githubToken !== null && githubToken !== undefined && refusedBinding(error),
        (error) =>
          Effect.logWarning("Paddock refused the agent's GitHub token", error).pipe(
            Effect.andThen(
              attempt("create the agent", () => createPadcodeAgent(api, request, undefined)),
            ),
          ),
      ),
    );
  } else if (githubToken !== undefined) {
    // Before the clone, so a private repository clones with the current token.
    yield* applyAgentGitHubToken(agentId, githubToken).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not set the agent's GitHub token", { agentId, cause }),
      ),
    );
  }
  const folder = repoFolderName(repoUrl);
  const sandboxRoot = `${SANDBOX_WORKSPACE}/${folder}`;
  const script = [
    "set -e",
    // Git answers a credential prompt with the placeholder; Paddock replaces the header outside.
    `git config --global credential.https://github.com.helper ${shellQuote(GIT_CREDENTIAL_HELPER)}`,
    `if [ ! -d ${shellQuote(`${sandboxRoot}/.git`)} ]; then`,
    `  rm -rf ${shellQuote(sandboxRoot)}`,
    `  git clone ${shellQuote(repoUrl)} ${shellQuote(sandboxRoot)}`,
    "fi",
    `cd ${shellQuote(sandboxRoot)}`,
    // Commits made from the app need an identity in the sandbox repository.
    'git config user.name >/dev/null || git config user.name "Padcode"',
    'git config user.email >/dev/null || git config user.email "paddock-code@paddockai.dev"',
    "git rev-parse --show-toplevel",
  ].join("\n");
  const result = yield* attempt("clone the repository in the sandbox", () =>
    api.sandbox.exec(agentId, { command: ["bash", "-lc", script], timeoutSeconds: 600 }),
  );
  if (result.exitCode !== 0)
    return yield* new PaddockBootstrapError({
      step: "clone the repository in the sandbox",
      cause: new Error(`exit ${result.exitCode}: ${(result.stderr || result.stdout).slice(-2000)}`),
    });
  return { agentId, folder, workspaceRoot: toSandboxVirtualPath(agentId, sandboxRoot) };
});

const runPaddockBootstrap = Effect.fn("PaddockBootstrap.run")(function* () {
  const config = paddockBootstrapConfig();
  if (!config) return;
  yield* ensureProviderInstance(config);
  if (!config.repoUrl) return;
  const checkout = yield* ensureCheckout(config.repoUrl, yield* savedGitHubToken);
  const projects = yield* ProjectService.ProjectService;
  const seed = `paddock-code:project:${checkout.workspaceRoot}`;
  const { project, created } = yield* projects.bootstrap({
    commandId: CommandId.make(deriveId("cmd", `${seed}:${yield* Clock.currentTimeMillis}`, 0)),
    projectId: ProjectId.make(deriveId("prj", seed, 0)),
    title: checkout.folder,
    workspaceRoot: checkout.workspaceRoot,
  });
  yield* Effect.logInfo("Paddock bootstrap project ready", {
    projectId: project.id,
    workspaceRoot: checkout.workspaceRoot,
    agentId: checkout.agentId,
    created,
  });
});

/** Never stops the server: a failed bootstrap is logged and retried on the next start. */
export const runPaddockBootstrapSafely = runPaddockBootstrap().pipe(
  Effect.catchCause((cause) => Effect.logError("Paddock bootstrap failed", cause)),
);

/** Keeps the checkout agent's GitHub token in step with Settings; runs for the server's lifetime. */
export const runCheckoutGitHubTokenSync = Effect.suspend(() => {
  const repoUrl = paddockBootstrapConfig()?.repoUrl;
  return repoUrl
    ? checkoutAgentId(repoUrl).pipe(Effect.flatMap(runPaddockGitHubTokenSync))
    : Effect.void;
});
