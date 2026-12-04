/**
 * Paddock bootstrap (plan §2.2f, §3.2 "Projects"): the counterpart of T3's
 * --auto-bootstrap-project-from-cwd for a server whose checkouts live in Paddock sandboxes.
 *
 * With PADDOCK_API_KEY set it writes the `paddock-<harness>` provider instance into settings and
 * disables the default Codex and Claude instances, whose CLIs are not on this host. With
 * PADDOCK_BOOTSTRAP_REPO set it also creates (or adopts) the agent that holds that checkout, clones
 * the repository into /home/user/workspace/<repo> in its sandbox (the daemon's WorkDir), and creates
 * the project whose root is /sandboxes/<agentId>/home/user/workspace/<repo>. Every step is idempotent, so it runs on every start.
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
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";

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
export function repoFolderName(repoUrl: string): string {
  const last = repoUrl.replace(/[?#].*$/, "").replace(/\/+$/, "").split(/[/:]/).pop() ?? "repo";
  const name = last.replace(/\.git$/, "").replace(/[^A-Za-z0-9._-]/g, "-");
  return name && name !== "." && name !== ".." ? name : "repo";
}

/** The daemon's WorkDir in a Paddock sandbox: the files API root and the default exec cwd. */
export const SANDBOX_WORKSPACE = "/home/user/workspace";

const shellQuote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

export interface PaddockBootstrapConfig {
  readonly harness: string;
  readonly repoUrl: string | undefined;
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
    instanceId: ProviderInstanceId.make(`paddock-${short}`),
  };
}

/** Writes the Paddock provider instance and turns off the default instances this host cannot run. */
const ensureProviderInstance = Effect.fn("PaddockBootstrap.ensureProviderInstance")(function* (
  config: PaddockBootstrapConfig,
) {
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
  const needsTextGeneration = settings.textGenerationModelSelection?.instanceId !== config.instanceId;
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
  yield* Effect.logInfo("Paddock provider instance configured", { instanceId: config.instanceId });
});

/** Creates or adopts the checkout's agent and clones the repository into its sandbox. */
const ensureCheckout = Effect.fn("PaddockBootstrap.ensureCheckout")(function* (repoUrl: string) {
  const api = paddockApi();
  const agentId = deriveAgentId(repoUrl);
  const existing = yield* attempt("read the agent", () =>
    api.agents.get(agentId).catch((cause: { code?: string }) => {
      if (cause?.code === "not_found") return undefined;
      throw cause;
    }),
  );
  if (!existing)
    yield* attempt("create the agent", () =>
      api.agents.create({ id: agentId, metadata: { app: "paddock-code", repo: repoUrl } }),
    );
  const folder = repoFolderName(repoUrl);
  const sandboxRoot = `${SANDBOX_WORKSPACE}/${folder}`;
  const script = [
    "set -e",
    `if [ ! -d ${shellQuote(`${sandboxRoot}/.git`)} ]; then`,
    `  rm -rf ${shellQuote(sandboxRoot)}`,
    `  git clone ${shellQuote(repoUrl)} ${shellQuote(sandboxRoot)}`,
    "fi",
    `cd ${shellQuote(sandboxRoot)}`,
    // Commits made from the app need an identity in the sandbox repository.
    'git config user.name >/dev/null || git config user.name "Paddock Code"',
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

export const runPaddockBootstrap = Effect.fn("PaddockBootstrap.run")(function* () {
  const config = paddockBootstrapConfig();
  if (!config) return;
  yield* ensureProviderInstance(config);
  if (!config.repoUrl) return;
  const checkout = yield* ensureCheckout(config.repoUrl);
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
