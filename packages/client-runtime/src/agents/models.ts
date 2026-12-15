import type {
  AgentHarness,
  ConfigLayers,
  LiveFacts,
  Model,
  PaddockClient,
} from "@paddockai/client";
import type { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { mFallback, msg, type M } from "gt-i18n";

import { PADCODE_HARNESS, paddockProvider } from "../paddockSessionConfig.ts";
import { type PaddockSessionError, toPaddockSessionError } from "../paddockThreadCommands.ts";
import type { AtomCommand } from "../state/runtime.ts";

const CATALOG_IDLE_MS = 5 * 60_000;
const RETRY_FIRST_MS = 5_000;
const RETRY_MAX_MS = 5 * 60_000;
const NEVER_CHECKED = DateTime.formatIso(DateTime.makeUnsafe(0));

/** One harness of an agent: what its probe reported, and the models it runs. */
export interface AgentHarnessModels {
  readonly harness: AgentHarness;
  /** Null when the models could not be read. */
  readonly models: ReadonlyArray<Model> | null;
}

/** A project model provider as the Padcode API lists it: whether its key worked when last used. */
export interface ModelProviderHealth {
  readonly name: string;
  readonly status: "ok" | "failing";
  readonly lastError: string | null;
}

export interface AgentModelCatalog {
  readonly harnesses: ReadonlyArray<AgentHarnessModels>;
  /** The agent config's model: what a new session of the template harness runs. */
  readonly defaultModel: string | null;
  /** The project's model providers whose key failed, with what the provider answered. */
  readonly failingProviders: ReadonlyArray<{ readonly name: string; readonly error: string }>;
}

/** The catalog before it is read: no harness, no default model. */
export const EMPTY_AGENT_MODEL_CATALOG: AgentModelCatalog = {
  harnesses: [],
  defaultModel: null,
  failingProviders: [],
};

type CatalogResult = AsyncResult.AsyncResult<AgentModelCatalog, PaddockSessionError>;

const NO_PROVIDERS: ReadonlyArray<ServerProvider> = [];

function harnessProvider(
  catalog: AgentModelCatalog,
  harness: string,
  session: { readonly live: LiveFacts | null; readonly sessionModel: string | null },
  resolve: M,
): ServerProvider {
  const entry = catalog.harnesses.find((candidate) => candidate.harness.harness === harness);
  const defaultModel = harness === PADCODE_HARNESS ? catalog.defaultModel : null;
  const provider = paddockProvider(
    {
      harness,
      models: entry?.models ?? [],
      live: session.live,
      sessionModel: session.sessionModel,
      defaultModel,
      checkedAt: entry?.harness.checkedAt ?? NEVER_CHECKED,
      commands: entry?.harness.commands ?? null,
    },
    resolve,
  );
  const running = session.live?.model ?? session.sessionModel ?? defaultModel;
  const model = entry?.models?.find((candidate) => candidate.name === running);
  const failing =
    model?.scope === "project"
      ? catalog.failingProviders.find((candidate) => candidate.name === model.provider)
      : undefined;
  return failing === undefined
    ? provider
    : {
        ...provider,
        status: "warning",
        message: resolve(
          msg({
            context: "model provider status",
          })`The ${{ provider: failing.name }} model provider's key failed: ${{ error: failing.error }}`,
        ),
      };
}

/**
 * Every harness of the agent as a provider. A new thread runs on the template's harness, so only
 * that one is on; the others are listed so the threads and subagents that run on them show it.
 */
export function agentCatalogProviders(
  catalog: AgentModelCatalog,
  resolve: M = mFallback,
): ReadonlyArray<ServerProvider> {
  return catalog.harnesses.map((entry) => {
    const provider = harnessProvider(
      catalog,
      entry.harness.harness,
      { live: null, sessionModel: null },
      resolve,
    );
    return entry.harness.harness === PADCODE_HARNESS ? provider : { ...provider, enabled: false };
  });
}

/**
 * The one provider a session or draft picks its model from: its harness, with what the session
 * runs now on top of the agent's catalog. Without a session model (a draft), the agent config's
 * model is the default.
 */
export function agentSessionProvider(
  catalog: AgentModelCatalog,
  session: {
    readonly harness: string;
    readonly live: LiveFacts | null;
    readonly sessionModel: string | null;
  },
  resolve: M = mFallback,
): ServerProvider {
  return harnessProvider(catalog, session.harness, session, resolve);
}

function statusOf(error: unknown): number | null {
  if (typeof error !== "object" || error === null) return null;
  const { status, cause } = error as { readonly status?: unknown; readonly cause?: unknown };
  if (typeof status === "number") return status;
  return cause === error ? null : statusOf(cause);
}

function isPermanentFailure(error: unknown): boolean {
  const status = statusOf(error);
  return status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

function readAgain<A, E>(
  get: Atom.AtomContext,
  failures: { count: number },
  read: Effect.Effect<A, E>,
): Effect.Effect<A, E, Scope.Scope> {
  return read.pipe(
    Effect.tap(() => Effect.sync(() => (failures.count = 0))),
    Effect.tapError((error) => {
      if (isPermanentFailure(error)) return Effect.void;
      const delay = Math.min(RETRY_FIRST_MS * 2 ** failures.count, RETRY_MAX_MS);
      failures.count += 1;
      return Effect.sleep(Duration.millis(delay)).pipe(
        Effect.andThen(Effect.sync(() => get.refreshSelf())),
        Effect.forkScoped,
      );
    }),
  );
}

/**
 * The one model catalog of each agent: its harnesses (`agent.harnesses()`), each harness's models
 * (`agent.models({ harness })`) and the agent config's model. Reading it never wakes the sandbox.
 * A failed read is read again with growing pauses, except a refusal (4xx); the last value stays.
 */
export function createAgentModelCatalog<E, P extends ModelProviderHealth>(input: {
  readonly client: () => Pick<PaddockClient, "agent">;
  readonly fetchAgentConfig: (agentId: string) => Promise<ConfigLayers>;
  readonly fetchModelProviders: () => Promise<ReadonlyArray<P>>;
  readonly toConfigError: (cause: unknown) => E;
  readonly resolve?: M;
  readonly label: string;
}) {
  const resolve = input.resolve ?? mFallback;

  const agentConfigAtom = Atom.family((agentId: string) => {
    const failures = { count: 0 };
    return Atom.make((get) =>
      readAgain(
        get,
        failures,
        Effect.tryPromise({
          try: () => input.fetchAgentConfig(agentId),
          catch: input.toConfigError,
        }),
      ),
    ).pipe(Atom.withLabel(`${input.label}:agent-config:${agentId}`));
  });

  const modelProviderFailures = { count: 0 };
  const modelProvidersAtom = Atom.make((get) =>
    readAgain(
      get,
      modelProviderFailures,
      Effect.tryPromise({ try: input.fetchModelProviders, catch: input.toConfigError }),
    ),
  ).pipe(Atom.withLabel(`${input.label}:model-providers`));

  const agentHarnessesAtom = Atom.family((agentId: EnvironmentId) => {
    const failures = { count: 0 };
    return Atom.make((get) =>
      readAgain(
        get,
        failures,
        Effect.tryPromise({
          try: () => input.client().agent(agentId).harnesses(),
          catch: toPaddockSessionError,
        }).pipe(Effect.map(({ harnesses }): ReadonlyArray<AgentHarness> => harnesses)),
      ),
    ).pipe(Atom.setIdleTTL(CATALOG_IDLE_MS), Atom.withLabel(`${input.label}:harnesses:${agentId}`));
  });

  const harnessModelsFamily = Atom.family((key: string) => {
    const [agentId, harness] = JSON.parse(key) as [string, string];
    const failures = { count: 0 };
    return Atom.make((get) =>
      readAgain(
        get,
        failures,
        Effect.tryPromise({
          try: () => input.client().agent(agentId).models({ harness }).all(),
          catch: toPaddockSessionError,
        }).pipe(Effect.map((models): ReadonlyArray<Model> => models)),
      ),
    ).pipe(Atom.setIdleTTL(CATALOG_IDLE_MS), Atom.withLabel(`${input.label}:models:${key}`));
  });
  const harnessModelsAtom = (agentId: EnvironmentId, harness: string) =>
    harnessModelsFamily(JSON.stringify([agentId, harness]));

  const failingProviders = (get: Atom.AtomContext) =>
    AsyncResult.getOrElse(get(modelProvidersAtom), () => []).flatMap((provider) =>
      provider.status === "failing"
        ? [{ name: provider.name, error: provider.lastError ?? "" }]
        : [],
    );
  const defaultModelOf = (get: Atom.AtomContext, agentId: EnvironmentId) =>
    Option.match(AsyncResult.value(get(agentConfigAtom(agentId))), {
      onNone: () => null,
      onSome: (layers) => layers.merged.model,
    });
  const settled = (get: Atom.AtomContext, next: AgentModelCatalog): CatalogResult => {
    const previous = Option.getOrNull(get.self<CatalogResult>());
    return previous !== null &&
      AsyncResult.isSuccess(previous) &&
      !previous.waiting &&
      JSON.stringify(previous.value) === JSON.stringify(next)
      ? previous
      : AsyncResult.success(next);
  };
  const stillLoading = (get: Atom.AtomContext): CatalogResult => {
    const previous = Option.getOrNull(get.self<CatalogResult>());
    return previous !== null && AsyncResult.isSuccess(previous)
      ? previous
      : AsyncResult.initial(true);
  };

  const agentModelCatalogAtom = Atom.family((agentId: EnvironmentId) =>
    Atom.make((get): CatalogResult => {
      const harnessesResult = get(agentHarnessesAtom(agentId));
      const harnesses = Option.getOrNull(AsyncResult.value(harnessesResult));
      if (harnesses === null) {
        return AsyncResult.isFailure(harnessesResult)
          ? AsyncResult.failure(harnessesResult.cause)
          : AsyncResult.initial(true);
      }
      const config = get(agentConfigAtom(agentId));
      const models = harnesses.map((harness) => get(harnessModelsAtom(agentId, harness.harness)));
      if (AsyncResult.isInitial(config) || models.some(AsyncResult.isInitial)) {
        return stillLoading(get);
      }
      return settled(get, {
        harnesses: harnesses.map((harness, index) => ({
          harness,
          models: Option.getOrNull(AsyncResult.value(models[index]!)),
        })),
        defaultModel: defaultModelOf(get, agentId),
        failingProviders: failingProviders(get),
      });
    }).pipe(Atom.withLabel(`${input.label}:catalog:${agentId}`)),
  );

  const agentSessionCatalogFamily = Atom.family((key: string) => {
    const [agentId, harness] = JSON.parse(key) as [EnvironmentId, string];
    return Atom.make((get): CatalogResult => {
      const models = get(harnessModelsAtom(agentId, harness));
      const template = harness === PADCODE_HARNESS;
      const config = template ? get(agentConfigAtom(agentId)) : null;
      if (AsyncResult.isInitial(models) || (config !== null && AsyncResult.isInitial(config))) {
        return stillLoading(get);
      }
      const probed = Option.getOrNull(AsyncResult.value(get(agentHarnessesAtom(agentId))))?.find(
        (candidate) => candidate.harness === harness,
      );
      return settled(get, {
        harnesses: [
          {
            harness: probed ?? { harness, commands: null, subagents: null, checkedAt: null },
            models: Option.getOrNull(AsyncResult.value(models)),
          },
        ],
        defaultModel: template ? defaultModelOf(get, agentId) : null,
        failingProviders: failingProviders(get),
      });
    }).pipe(Atom.withLabel(`${input.label}:session-catalog:${key}`));
  });
  /**
   * One harness of the agent, as a session or draft on it picks its model: settled once that
   * harness's models (and, for the template harness, the agent config) are read.
   */
  const agentSessionCatalogAtom = (agentId: EnvironmentId, harness: string) =>
    agentSessionCatalogFamily(JSON.stringify([agentId, harness]));

  /** The agent's harnesses as providers; none until the catalog is read. */
  const agentProvidersAtom = Atom.family((agentId: EnvironmentId) =>
    Atom.make((get): ReadonlyArray<ServerProvider> => {
      const catalog = get(agentModelCatalogAtom(agentId));
      if (!AsyncResult.isSuccess(catalog)) return NO_PROVIDERS;
      const previous = Option.getOrNull(get.self<ReadonlyArray<ServerProvider>>());
      const providers = agentCatalogProviders(catalog.value, resolve);
      return previous !== null && JSON.stringify(previous) === JSON.stringify(providers)
        ? previous
        : providers;
    }).pipe(Atom.withLabel(`${input.label}:providers:${agentId}`)),
  );

  /** Reads the agent's harnesses, their models and the agent config again. */
  const reloadAgentModels = (registry: AtomRegistry.AtomRegistry, agentId: EnvironmentId) => {
    const known = Option.getOrNull(AsyncResult.value(registry.get(agentHarnessesAtom(agentId))));
    for (const harness of known ?? []) {
      registry.refresh(harnessModelsAtom(agentId, harness.harness));
    }
    registry.refresh(agentHarnessesAtom(agentId));
    registry.refresh(agentConfigAtom(agentId));
    registry.refresh(modelProvidersAtom);
  };

  /** Reloads the agent's catalog and settles with its providers once every read is back. */
  const refreshAgentModels: AtomCommand<
    { readonly environmentId: EnvironmentId },
    { readonly providers: ReadonlyArray<ServerProvider> },
    PaddockSessionError
  > = {
    label: `${input.label}:refresh`,
    run: (registry, { environmentId: agentId }) =>
      Effect.scoped(
        Effect.gen(function* () {
          const catalogAtom = agentModelCatalogAtom(agentId);
          yield* AtomRegistry.mount(registry, catalogAtom);
          reloadAgentModels(registry, agentId);
          const harnesses = yield* AtomRegistry.getResult(registry, agentHarnessesAtom(agentId), {
            suspendOnWaiting: true,
          });
          yield* Effect.forEach(harnesses, (harness) =>
            AtomRegistry.getResult(registry, harnessModelsAtom(agentId, harness.harness), {
              suspendOnWaiting: true,
            }).pipe(Effect.ignore),
          );
          yield* AtomRegistry.getResult(registry, agentConfigAtom(agentId), {
            suspendOnWaiting: true,
          }).pipe(Effect.ignore);
          const catalog = yield* AtomRegistry.getResult(registry, catalogAtom, {
            suspendOnWaiting: true,
          });
          return { providers: agentCatalogProviders(catalog, resolve) };
        }),
      ),
  };

  return {
    modelProvidersAtom,
    agentConfigAtom,
    agentModelCatalogAtom,
    agentSessionCatalogAtom,
    agentProvidersAtom,
    reloadAgentModels,
    refreshAgentModels,
  };
}
