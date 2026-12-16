import {
  type AgentHarness,
  type ConfigLayers,
  type LiveFacts,
  type Model,
  type PaddockClient,
  PaddockError,
} from "@paddockai/client";
import type { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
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
  readonly harness: string;
  /** Null when the agent's harness list has not named this harness. */
  readonly probe: AgentHarness | null;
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
  const entry = catalog.harnesses.find((candidate) => candidate.harness === harness);
  const defaultModel = harness === PADCODE_HARNESS ? catalog.defaultModel : null;
  const provider = paddockProvider(
    {
      harness,
      models: entry?.models ?? [],
      live: session.live,
      sessionModel: session.sessionModel,
      defaultModel,
      checkedAt: entry?.probe?.checkedAt ?? NEVER_CHECKED,
      commands: entry?.probe?.commands ?? null,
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
      entry.harness,
      { live: null, sessionModel: null },
      resolve,
    );
    return entry.harness === PADCODE_HARNESS ? provider : { ...provider, enabled: false };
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

type RetryAfter<E> = (error: E, now: number) => number | null;

const paddockRetryAfter: RetryAfter<PaddockSessionError> = ({ cause }) =>
  !PaddockError.is(cause) ? 0 : cause.retryable ? (cause.retryAfterMs ?? 0) : null;

const padcodeApiRetryAfter: RetryAfter<unknown> = (error, now) => {
  const { status, retryAt, retryAfterMs } =
    typeof error === "object" && error !== null
      ? (error as {
          readonly status?: unknown;
          readonly retryAt?: unknown;
          readonly retryAfterMs?: unknown;
        })
      : {};
  if (
    typeof status === "number" &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429
  ) {
    return null;
  }
  if (typeof retryAfterMs === "number" && retryAfterMs >= 0) return retryAfterMs;
  const at = typeof retryAt === "string" ? Date.parse(retryAt) : Number.NaN;
  return Number.isNaN(at) ? 0 : Math.max(0, at - now);
};

interface Backoff {
  attempt: number;
}

function readAgain<A, E>(
  get: Atom.AtomContext,
  backoff: Backoff,
  read: Effect.Effect<A, E>,
  retryAfter: RetryAfter<E>,
): Effect.Effect<A, E, Scope.Scope> {
  return read.pipe(
    Effect.tap(() => Effect.sync(() => (backoff.attempt = 0))),
    Effect.tapError((error) =>
      Clock.currentTimeMillis.pipe(
        Effect.flatMap((now) => {
          const earliest = retryAfter(error, now);
          if (earliest === null) return Effect.void;
          const pause = Math.max(
            earliest,
            Math.min(RETRY_FIRST_MS * 2 ** backoff.attempt, RETRY_MAX_MS),
          );
          backoff.attempt += 1;
          return Random.next.pipe(
            Effect.flatMap((jitter) =>
              Effect.sleep(
                Duration.millis(Math.min(pause * (1 + jitter / 2), Math.max(pause, RETRY_MAX_MS))),
              ),
            ),
            Effect.andThen(Effect.sync(() => get.refreshSelf())),
            Effect.forkScoped,
          );
        }),
      ),
    ),
  );
}

/**
 * Each agent's model catalog: harnesses, their models and the agent config's model; never wakes
 * the sandbox. Reads wait for `client` (the signed-in user's), so it is loading, not failed, before
 * sign-in. A failed read is read again after a growing pause unless retrying cannot help.
 */
export function createAgentModelCatalog<E, P extends ModelProviderHealth>(input: {
  readonly client: () => Promise<Pick<PaddockClient, "agent">>;
  readonly fetchAgentConfig: (agentId: string) => Promise<ConfigLayers>;
  readonly fetchModelProviders: () => Promise<ReadonlyArray<P>>;
  readonly toConfigError: (cause: unknown) => E;
  readonly resolve?: M;
  readonly label: string;
}) {
  const resolve = input.resolve ?? mFallback;
  const backoffs = new Map<string, Backoff>();
  const backoffFor = (key: string): Backoff => {
    const known = backoffs.get(key);
    if (known !== undefined) return known;
    const backoff = { attempt: 0 };
    backoffs.set(key, backoff);
    return backoff;
  };

  const agentConfigAtom = Atom.family((agentId: string) => {
    const backoff = backoffFor(`config:${agentId}`);
    return Atom.make((get) =>
      readAgain(
        get,
        backoff,
        Effect.tryPromise({
          try: () => input.fetchAgentConfig(agentId),
          catch: input.toConfigError,
        }),
        padcodeApiRetryAfter,
      ),
    ).pipe(Atom.withLabel(`${input.label}:agent-config:${agentId}`));
  });

  const modelProvidersAtom = Atom.make((get) =>
    readAgain(
      get,
      backoffFor("model-providers"),
      Effect.tryPromise({ try: input.fetchModelProviders, catch: input.toConfigError }),
      padcodeApiRetryAfter,
    ),
  ).pipe(Atom.withLabel(`${input.label}:model-providers`));

  const agentHarnessesAtom = Atom.family((agentId: EnvironmentId) => {
    const backoff = backoffFor(`harnesses:${agentId}`);
    return Atom.make((get) =>
      readAgain(
        get,
        backoff,
        Effect.tryPromise({
          try: async () => (await input.client()).agent(agentId).harnesses(),
          catch: toPaddockSessionError,
        }).pipe(Effect.map(({ harnesses }): ReadonlyArray<AgentHarness> => harnesses)),
        paddockRetryAfter,
      ),
    ).pipe(Atom.setIdleTTL(CATALOG_IDLE_MS), Atom.withLabel(`${input.label}:harnesses:${agentId}`));
  });

  const harnessModelsFamily = Atom.family((key: string) => {
    const [agentId, harness] = JSON.parse(key) as [string, string];
    const backoff = backoffFor(`models:${key}`);
    return Atom.make((get) =>
      readAgain(
        get,
        backoff,
        Effect.tryPromise({
          try: async () => (await input.client()).agent(agentId).models({ harness }).all(),
          catch: toPaddockSessionError,
        }).pipe(Effect.map((models): ReadonlyArray<Model> => models)),
        paddockRetryAfter,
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
      JSON.stringify(previous.value) === JSON.stringify(next)
      ? previous
      : AsyncResult.success(next);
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
        const previous = Option.getOrNull(get.self<CatalogResult>());
        return previous !== null && AsyncResult.isSuccess(previous)
          ? previous
          : AsyncResult.initial(true);
      }
      return settled(get, {
        harnesses: harnesses.map((harness, index) => ({
          harness: harness.harness,
          probe: harness,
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
      const probes = get(agentHarnessesAtom(agentId));
      const template = harness === PADCODE_HARNESS;
      const config = template ? get(agentConfigAtom(agentId)) : null;
      const failing = failingProviders(get);
      if (
        AsyncResult.isInitial(models) ||
        AsyncResult.isInitial(probes) ||
        (config !== null && AsyncResult.isInitial(config))
      ) {
        return AsyncResult.initial(true);
      }
      const probe =
        Option.getOrNull(AsyncResult.value(probes))?.find(
          (candidate) => candidate.harness === harness,
        ) ?? null;
      return settled(get, {
        harnesses: [{ harness, probe, models: Option.getOrNull(AsyncResult.value(models)) }],
        defaultModel: template ? defaultModelOf(get, agentId) : null,
        failingProviders: failing,
      });
    }).pipe(Atom.withLabel(`${input.label}:session-catalog:${key}`));
  });
  const noSessionCatalogAtom = Atom.make(
    AsyncResult.initial<AgentModelCatalog, PaddockSessionError>(),
  ).pipe(Atom.withLabel(`${input.label}:session-catalog:none`));
  /**
   * One harness of the agent, as a session or draft on it picks its model: settled once that
   * harness's models, the agent's harness list and, for the template harness, the agent config
   * are read. A null agent never settles.
   */
  const agentSessionCatalogAtom = (agentId: EnvironmentId | null, harness: string) =>
    agentId === null
      ? noSessionCatalogAtom
      : agentSessionCatalogFamily(JSON.stringify([agentId, harness]));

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
      backoffFor(`models:${JSON.stringify([agentId, harness.harness])}`).attempt = 0;
      registry.refresh(harnessModelsAtom(agentId, harness.harness));
    }
    for (const key of [`harnesses:${agentId}`, `config:${agentId}`, "model-providers"]) {
      backoffFor(key).attempt = 0;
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
