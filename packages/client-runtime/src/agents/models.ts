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
const RETRY = Duration.seconds(5);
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

/** A read that failed is read again after a pause; the value it had stays until then. */
function readAgain<A, E>(
  get: Atom.AtomContext,
  read: Effect.Effect<A, E>,
): Effect.Effect<A, E, Scope.Scope> {
  return read.pipe(
    Effect.tapError(() =>
      Effect.sleep(RETRY).pipe(
        Effect.andThen(Effect.sync(() => get.refreshSelf())),
        Effect.forkScoped,
      ),
    ),
  );
}

/**
 * The one model catalog of each agent: its harnesses (`agent.harnesses()`), each harness's models
 * (`agent.models({ harness })`) and the agent config's model. Reading it never wakes the sandbox.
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

  const agentConfigAtom = Atom.family((agentId: string) =>
    Atom.make((get) =>
      readAgain(
        get,
        Effect.tryPromise({
          try: () => input.fetchAgentConfig(agentId),
          catch: input.toConfigError,
        }),
      ),
    ).pipe(Atom.withLabel(`${input.label}:agent-config:${agentId}`)),
  );

  const modelProvidersAtom = Atom.make((get) =>
    readAgain(
      get,
      Effect.tryPromise({ try: input.fetchModelProviders, catch: input.toConfigError }),
    ),
  ).pipe(Atom.withLabel(`${input.label}:model-providers`));

  const agentHarnessesAtom = Atom.family((agentId: EnvironmentId) =>
    Atom.make((get) =>
      readAgain(
        get,
        Effect.tryPromise({
          try: () => input.client().agent(agentId).harnesses(),
          catch: toPaddockSessionError,
        }).pipe(Effect.map(({ harnesses }): ReadonlyArray<AgentHarness> => harnesses)),
      ),
    ).pipe(Atom.setIdleTTL(CATALOG_IDLE_MS), Atom.withLabel(`${input.label}:harnesses:${agentId}`)),
  );

  const harnessModelsFamily = Atom.family((key: string) => {
    const [agentId, harness] = JSON.parse(key) as [string, string];
    return Atom.make((get) =>
      readAgain(
        get,
        Effect.tryPromise({
          try: () => input.client().agent(agentId).models({ harness }).all(),
          catch: toPaddockSessionError,
        }).pipe(Effect.map((models): ReadonlyArray<Model> => models)),
      ),
    ).pipe(Atom.setIdleTTL(CATALOG_IDLE_MS), Atom.withLabel(`${input.label}:models:${key}`));
  });
  const harnessModelsAtom = (agentId: EnvironmentId, harness: string) =>
    harnessModelsFamily(JSON.stringify([agentId, harness]));

  /**
   * Settled once the harnesses, every harness's models and the agent config are read. A harness
   * whose models failed offers none; a failed agent config leaves no model as the default.
   */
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
        return AsyncResult.initial(true);
      }
      const next: AgentModelCatalog = {
        harnesses: harnesses.map((harness, index) => ({
          harness,
          models: Option.getOrNull(AsyncResult.value(models[index]!)),
        })),
        defaultModel: Option.match(AsyncResult.value(config), {
          onNone: () => null,
          onSome: (layers) => layers.merged.model,
        }),
        failingProviders: AsyncResult.getOrElse(get(modelProvidersAtom), () => []).flatMap(
          (provider) =>
            provider.status === "failing"
              ? [{ name: provider.name, error: provider.lastError ?? "" }]
              : [],
        ),
      };
      const previous = Option.getOrNull(get.self<CatalogResult>());
      return previous !== null &&
        AsyncResult.isSuccess(previous) &&
        !previous.waiting &&
        JSON.stringify(previous.value) === JSON.stringify(next)
        ? previous
        : AsyncResult.success(next);
    }).pipe(Atom.withLabel(`${input.label}:catalog:${agentId}`)),
  );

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
    const known = registry.get(agentHarnessesAtom(agentId));
    if (AsyncResult.isSuccess(known)) {
      for (const harness of known.value) {
        registry.refresh(harnessModelsAtom(agentId, harness.harness));
      }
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
    agentProvidersAtom,
    reloadAgentModels,
    refreshAgentModels,
  };
}
