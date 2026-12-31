import type { PaddockClient, Session, UsageRow } from "@paddockai/client";
import {
  USAGE_CONTRACT_VERSION,
  UsageDay,
  type EnvironmentId,
  type UsageAccessRequest,
  type UsageBucket,
  type UsageProviderKind,
  type UsageSource,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { enumerateDays, enumerateHourStarts } from "@t3tools/shared/usageFormat";
import { mergeUsage, type EnvironmentUsage, type MergedUsage } from "@t3tools/shared/usageMerge";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { AgentAccess } from "./agents/access.ts";
import type { AgentEntry } from "./agents/directory.ts";
import { toPaddockSessionError } from "./paddockThreadCommands.ts";

const HOUR_MS = 60 * 60 * 1000;

const isoAt = (instantMs: number) => DateTime.formatIso(DateTime.makeUnsafe(instantMs));

/** What one model used in one service mode; Paddock's other rows are sandbox time. */
type ModelUsage = Pick<UsageRow, "mode" | "requests" | "usage"> & {
  readonly provider: string;
  readonly model: string;
};

export interface PaddockUsagePeriod {
  readonly from: string;
  readonly to: string;
  readonly day: string;
  readonly hourStart?: string;
}

export interface PaddockUsageReading {
  readonly period: PaddockUsagePeriod;
  readonly models: ReadonlyArray<ModelUsage>;
}

const dayFormatters = new Map<string, Intl.DateTimeFormat>();
const offsetFormatters = new Map<string, Intl.DateTimeFormat>();

function zonedDay(instantMs: number, timeZone: string): string {
  let format = dayFormatters.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
    dayFormatters.set(timeZone, format);
  }
  return format.format(instantMs);
}

function zoneOffsetMs(instantMs: number, timeZone: string): number {
  let format = offsetFormatters.get(timeZone);
  if (format === undefined) {
    format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    offsetFormatters.set(timeZone, format);
  }
  const parts = Object.fromEntries(
    format.formatToParts(instantMs).map((part) => [part.type, Number(part.value)]),
  );
  const wall = Date.UTC(
    parts.year ?? 0,
    (parts.month ?? 1) - 1,
    parts.day ?? 1,
    parts.hour ?? 0,
    parts.minute ?? 0,
    parts.second ?? 0,
  );
  return wall - Math.floor(instantMs / 1000) * 1000;
}

function zonedDayStartHourMs(day: string, timeZone: string): number {
  const [year = 0, month = 1, dayOfMonth = 1] = day.split("-").map(Number);
  const wallMidnight = Date.UTC(year, month - 1, dayOfMonth);
  const guess = wallMidnight - zoneOffsetMs(wallMidnight, timeZone);
  const midnight = wallMidnight - zoneOffsetMs(guess, timeZone);
  return Math.floor(midnight / HOUR_MS) * HOUR_MS;
}

function nextDay(day: string): string {
  const [year = 0, month = 1, dayOfMonth = 1] = day.split("-").map(Number);
  return isoAt(Date.UTC(year, month - 1, dayOfMonth + 1)).slice(0, 10);
}

export function paddockUsagePeriods(window: UsageSummaryInput): ReadonlyArray<PaddockUsagePeriod> {
  if (
    window.resolution === "hour" &&
    window.sinceTime !== undefined &&
    window.untilTime !== undefined
  ) {
    return enumerateHourStarts(window.sinceTime, window.untilTime).map((hourStart) => {
      const startMs = Date.parse(hourStart);
      const fromMs = Math.ceil(startMs / HOUR_MS) * HOUR_MS;
      return {
        from: isoAt(fromMs),
        to: isoAt(fromMs + HOUR_MS),
        day: zonedDay(fromMs, window.timeZone),
        hourStart,
      };
    });
  }
  return enumerateDays(window.sinceDay, window.untilDay).map((day) => ({
    from: isoAt(zonedDayStartHourMs(day, window.timeZone)),
    to: isoAt(zonedDayStartHourMs(nextDay(day), window.timeZone)),
    day,
  }));
}

/**
 * The summary with each source's session count: the agent's sessions active during the window whose
 * harness reports to the source's provider. Paddock's usage carries no sessions.
 */
export function paddockUsageWithSessions(
  summary: UsageSummary,
  sessions: ReadonlyArray<Pick<Session, "harness" | "createdAt" | "deleted" | "summary">>,
  window: UsageSummaryInput,
): UsageSummary {
  const periods = paddockUsagePeriods(window);
  const first = periods[0];
  const last = periods.at(-1);
  if (first === undefined || last === undefined) return summary;
  const fromMs = Date.parse(first.from);
  const toMs = Date.parse(last.to);
  const counts = new Map<UsageProviderKind, number>();
  for (const session of sessions) {
    if (session.deleted || Date.parse(session.createdAt) >= toMs) continue;
    if (Date.parse(session.summary.lastActivityAt) < fromMs) continue;
    const provider = paddockUsageProvider({ provider: session.harness, model: session.harness });
    counts.set(provider, (counts.get(provider) ?? 0) + 1);
  }
  const sourced = new Set(summary.sources.map((source) => source.fingerprint.provider));
  let unmatched = 0;
  for (const [provider, count] of counts) if (!sourced.has(provider)) unmatched += count;
  return {
    ...summary,
    sources: summary.sources.map((source) => ({
      ...source,
      distinctSessions:
        (counts.get(source.fingerprint.provider) ?? 0) +
        (summary.sources.length === 1 ? unmatched : 0),
    })),
  };
}

export function paddockUsageProvider(
  usage: Pick<ModelUsage, "provider" | "model">,
): UsageProviderKind {
  const provider = usage.provider.toLowerCase();
  const model = usage.model.toLowerCase();
  if (provider === "anthropic" || model.startsWith("claude")) return "claude";
  if (provider === "xai" || model.startsWith("grok")) return "grok";
  if (provider === "openai" || /^(gpt|o\d|codex)/.test(model)) return "codex";
  return "opencode";
}

/** USD per token. */
export interface UsageTokenRates {
  readonly input: number;
  readonly output: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
}

export interface UsageSpeedRates extends UsageTokenRates {
  readonly fast: UsageTokenRates | null;
}

/** A model's list price, as the Padcode API's `GET /usage/prices` answers it. */
export interface UsageModelRate extends UsageSpeedRates {
  readonly tiers: ReadonlyArray<{ readonly aboveTokens: number; readonly rate: UsageSpeedRates }>;
}

/** The user's own price for a model, in USD per million tokens; omitted cache rates use input. */
export interface UsageModelPriceOverride {
  readonly inputCostPerMillionTokens: number;
  readonly outputCostPerMillionTokens: number;
  readonly cacheReadCostPerMillionTokens?: number;
  readonly cacheWriteCostPerMillionTokens?: number;
}

/** The user's prices and model mappings, as Padcode user settings keep them. */
export interface UsagePriceSettings {
  readonly usagePriceOverrides: Readonly<Record<string, UsageModelPriceOverride>>;
  readonly usageModelAliases: Readonly<Record<string, string>>;
}

export interface PaddockUsagePrices extends UsagePriceSettings {
  readonly fetchedAt: string | null;
  readonly rates: Readonly<Record<string, UsageModelRate>>;
}

export const NO_USAGE_PRICES: PaddockUsagePrices = {
  fetchedAt: null,
  rates: {},
  usagePriceOverrides: {},
  usageModelAliases: {},
};

function resolveUsageModelAliases(
  aliases: Readonly<Record<string, string>>,
): ReadonlyMap<string, string> {
  const resolved = new Map<string, string>();
  for (const model of Object.keys(aliases)) {
    const seen = new Set([model]);
    let target = aliases[model]!;
    while (Object.hasOwn(aliases, target) && !seen.has(target)) {
      seen.add(target);
      target = aliases[target]!;
    }
    if (!seen.has(target)) resolved.set(model, target);
  }
  return resolved;
}

function overrideRate(price: UsageModelPriceOverride): UsageModelRate {
  const input = price.inputCostPerMillionTokens / 1_000_000;
  return {
    input,
    output: price.outputCostPerMillionTokens / 1_000_000,
    cacheRead: (price.cacheReadCostPerMillionTokens ?? price.inputCostPerMillionTokens) / 1_000_000,
    cacheWrite:
      (price.cacheWriteCostPerMillionTokens ?? price.inputCostPerMillionTokens) / 1_000_000,
    fast: null,
    tiers: [],
  };
}

function paddockUsageRateModels(
  readings: ReadonlyArray<PaddockUsageReading>,
  usageModelAliases: Readonly<Record<string, string>>,
): ReadonlyArray<string> {
  const aliases = resolveUsageModelAliases(usageModelAliases);
  const models = new Set<string>();
  for (const { models: usages } of readings) {
    for (const usage of usages) {
      if (usage.requests > 0) models.add(aliases.get(usage.model) ?? usage.model);
    }
  }
  return [...models].sort();
}

function categoryCost(usage: ModelUsage["usage"], rates: UsageTokenRates) {
  return {
    input: usage.inputTokens * rates.input,
    cacheRead: usage.cacheReadTokens * rates.cacheRead,
    cacheWrite: usage.cacheWriteTokens * rates.cacheWrite,
    output: usage.outputTokens * rates.output,
  };
}

const sumCategories = (cost: ReturnType<typeof categoryCost>) =>
  cost.input + cost.cacheRead + cost.cacheWrite + cost.output;

function priceModelUsage(rate: UsageModelRate, usage: ModelUsage) {
  const tokens = usage.usage;
  const prompt =
    (tokens.inputTokens + tokens.cacheReadTokens + tokens.cacheWriteTokens) /
    Math.max(1, usage.requests);
  const tier = rate.tiers.find((candidate) => prompt > candidate.aboveTokens)?.rate ?? rate;
  const fast = usage.mode === "fast";
  const rates = fast ? (tier.fast ?? rate.fast ?? tier) : tier;
  const cost = categoryCost(tokens, rates);
  const costUsd = sumCategories(cost);
  return {
    costUsd,
    category: cost,
    fastCostUsd: fast ? costUsd : 0,
    speedPremiumUsd: fast ? costUsd - sumCategories(categoryCost(tokens, tier)) : 0,
    cacheSavingsUsd: tokens.cacheReadTokens * (rates.input - rates.cacheRead),
  };
}

interface BucketTotals {
  day: string;
  hourStart: string | undefined;
  provider: UsageProviderKind;
  model: string;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  requests: number;
  costUsd: number;
  cacheSavingsUsd: number;
  category: { input: number; cacheRead: number; cacheWrite: number; output: number } | null;
  fastCostUsd: number;
  speedPremiumUsd: number;
  unpricedRecords: number;
  unpricedTokens: number;
}

const roundUsd = (value: number) => Math.round(value * 1e6) / 1e6;

export function paddockUsageSummary(input: {
  readonly agentId: string;
  readonly window: UsageSummaryInput;
  readonly readings: ReadonlyArray<PaddockUsageReading>;
  readonly readAt: string;
  readonly prices: PaddockUsagePrices;
}): UsageSummary {
  const aliases = resolveUsageModelAliases(input.prices.usageModelAliases);
  const totals = new Map<string, BucketTotals>();
  for (const { period, models } of input.readings) {
    for (const usage of models) {
      if (usage.requests === 0) continue;
      const provider = paddockUsageProvider(usage);
      const model = aliases.get(usage.model) ?? usage.model;
      const key = JSON.stringify([period.day, period.hourStart ?? null, provider, model]);
      const entry = totals.get(key) ?? {
        day: period.day,
        hourStart: period.hourStart,
        provider,
        model,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        requests: 0,
        costUsd: 0,
        cacheSavingsUsd: 0,
        category: null,
        fastCostUsd: 0,
        speedPremiumUsd: 0,
        unpricedRecords: 0,
        unpricedTokens: 0,
      };
      const tokens = usage.usage;
      entry.input += tokens.inputTokens;
      entry.cacheRead += tokens.cacheReadTokens;
      entry.cacheWrite += tokens.cacheWriteTokens;
      entry.output += tokens.outputTokens;
      entry.requests += usage.requests;
      const { usagePriceOverrides, rates } = input.prices;
      const rate = Object.hasOwn(usagePriceOverrides, model)
        ? overrideRate(usagePriceOverrides[model]!)
        : Object.hasOwn(rates, model)
          ? rates[model]!
          : null;
      if (rate === null) {
        entry.unpricedRecords += usage.requests;
        entry.unpricedTokens +=
          tokens.inputTokens +
          tokens.cacheReadTokens +
          tokens.cacheWriteTokens +
          tokens.outputTokens;
      } else {
        const priced = priceModelUsage(rate, usage);
        entry.costUsd += priced.costUsd;
        entry.cacheSavingsUsd += priced.cacheSavingsUsd;
        entry.fastCostUsd += priced.fastCostUsd;
        entry.speedPremiumUsd += priced.speedPremiumUsd;
        const category = entry.category ?? { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
        category.input += priced.category.input;
        category.cacheRead += priced.category.cacheRead;
        category.cacheWrite += priced.category.cacheWrite;
        category.output += priced.category.output;
        entry.category = category;
      }
      totals.set(key, entry);
    }
  }
  const buckets = [...totals.values()].map((entry): UsageBucket => {
    const fastCostUsd = roundUsd(entry.fastCostUsd);
    const speedPremiumUsd = roundUsd(entry.speedPremiumUsd);
    return {
      day: UsageDay.make(entry.day),
      ...(entry.hourStart === undefined ? {} : { hourStart: entry.hourStart }),
      provider: entry.provider,
      model: entry.model,
      totals: {
        uncachedInputTokens: entry.input,
        cachedInputTokens: entry.cacheRead,
        cacheCreationTokens: entry.cacheWrite,
        outputTokens: entry.output,
        reasoningTokens: 0,
      },
      costUsd: entry.costUsd,
      cacheSavingsUsd: entry.cacheSavingsUsd,
      ...(entry.category === null
        ? {}
        : {
            categoryCostUsd: {
              input: roundUsd(entry.category.input),
              cacheRead: roundUsd(entry.category.cacheRead),
              cacheWrite: roundUsd(entry.category.cacheWrite),
              output: roundUsd(entry.category.output),
            },
          }),
      ...(fastCostUsd === 0 ? {} : { fastCostUsd }),
      ...(speedPremiumUsd === 0 ? {} : { speedPremiumUsd }),
      costSource: entry.unpricedRecords === entry.requests ? "unpriced" : "modelPriced",
      records: entry.requests,
      unpricedRecords: entry.unpricedRecords,
      unpricedTokens: entry.unpricedTokens,
      sessions: 0,
    };
  });
  const sources = [...new Set(buckets.map((bucket) => bucket.provider))].map(
    (provider): UsageSource => ({
      fingerprint: {
        hostId: input.agentId,
        provider,
        resolvedHomePath: `paddock:${input.agentId}`,
        volumeId: input.agentId,
      },
      status: "ok",
      scannedFiles: 0,
      skippedFiles: 0,
      malformedRecords: 0,
      distinctSessions: 0,
      message: null,
    }),
  );
  return {
    contractVersion: USAGE_CONTRACT_VERSION,
    readAt: input.readAt,
    timeZone: input.window.timeZone,
    sinceDay: input.window.sinceDay,
    untilDay: input.window.untilDay,
    buckets,
    sources,
    pricing: {
      status: input.prices.fetchedAt === null ? "unavailable" : "fresh",
      source: "padcode",
      fetchedAt: input.prices.fetchedAt,
      knownModels: Object.keys(input.prices.rates).length,
    },
    scanDurationMs: 0,
  };
}

/** An agent's usage, in the place of a T3 environment's. */
export interface EnvironmentUsageStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPending: boolean;
  readonly canReadDiagnostics: boolean;
  readonly accessRequests: readonly UsageAccessRequest[];
  readonly isConnected: boolean;
  /** False when the agent's grants leave out `usage:read`: its usage is not read at all. */
  readonly canReadUsage: boolean;
  readonly error: string | null;
  readonly summary: UsageSummary | null;
}

export interface PaddockUsageStatuses {
  readonly environments: ReadonlyArray<EnvironmentUsageStatus>;
  readonly agentsLoading: boolean;
  readonly agentsError: string | null;
}

export function mergeAnsweredUsage(
  environments: readonly EnvironmentUsageStatus[],
  keepBucket?: (bucket: UsageBucket) => boolean,
): MergedUsage {
  const answered: EnvironmentUsage[] = environments.flatMap(({ environmentId, label, summary }) =>
    summary === null
      ? []
      : [
          {
            environmentId,
            label,
            summary:
              keepBucket === undefined
                ? summary
                : { ...summary, buckets: summary.buckets.filter(keepBucket) },
          },
        ],
  );
  return mergeUsage(answered, USAGE_CONTRACT_VERSION);
}

/** The window key that lists the agents without reading their usage. */
export const AGENT_LIST_ONLY = "";

const MAX_READS_IN_FLIGHT = 6;
const RANGE_SPLIT = 4;
const LEAF_BATCH = 2 * RANGE_SPLIT;
const CLOSED_PERIOD_GRACE_MS = 5 * 60_000;
const USAGE_IDLE_TTL_MS = 5 * 60_000;
const READ_RETRY_MS = 15_000;
const PRICES_RETRY_MS = 60_000;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * The signed-in user's agents with their usage over a window, keyed by the window's JSON.
 * Usage of a period that ended is read once; the periods are read as one range and only ranges
 * that had model calls are split, so empty days and hours cost no read of their own.
 */
export function createPaddockUsage<E>(input: {
  readonly client: () => PaddockClient;
  readonly agentDirectoryAtom: Atom.Atom<AsyncResult.AsyncResult<ReadonlyArray<AgentEntry>, E>>;
  readonly agentAccessAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Pick<AgentAccess, "canReadUsage" | "isPending">>;
  readonly agentSessionsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<
    Pick<Session, "harness" | "createdAt" | "deleted" | "summary">
  > | null>;
  readonly fetchPrices: (models: ReadonlyArray<string>) => Promise<{
    readonly fetchedAt: string | null;
    readonly models: Readonly<Record<string, UsageModelRate>>;
  }>;
  readonly priceSettingsAtom: Atom.Atom<UsagePriceSettings>;
  readonly label: string;
}) {
  const closedPeriodUsage = new Map<string, ReadonlyArray<ModelUsage>>();
  const readQueue: Array<() => void> = [];
  let readsInFlight = 0;

  const limited = async <A>(read: () => Promise<A>): Promise<A> => {
    if (readsInFlight >= MAX_READS_IN_FLIGHT) {
      await new Promise<void>((resolve) => readQueue.push(resolve));
    }
    readsInFlight += 1;
    try {
      return await read();
    } finally {
      readsInFlight -= 1;
      readQueue.shift()?.();
    }
  };

  const readRange = async (
    agentId: string,
    from: string,
    to: string,
    signal: AbortSignal,
  ): Promise<ReadonlyArray<ModelUsage>> => {
    const key = JSON.stringify([agentId, from, to]);
    const cached = closedPeriodUsage.get(key);
    if (cached !== undefined) return cached;
    const { rows } = await limited(() => {
      signal.throwIfAborted();
      return input
        .client()
        .agent(agentId)
        .usage({ from, to, group: ["provider", "model", "mode"] }, { signal });
    });
    const models = rows.flatMap(({ provider, model, ...used }) =>
      provider === null || model === null ? [] : [{ provider, model, ...used }],
    );
    if (Date.parse(to) + CLOSED_PERIOD_GRACE_MS <= DateTime.toEpochMillis(DateTime.nowUnsafe())) {
      closedPeriodUsage.set(key, models);
    }
    return models;
  };

  const readPeriods = async (
    agentId: string,
    periods: ReadonlyArray<PaddockUsagePeriod>,
    signal: AbortSignal,
  ): Promise<ReadonlyArray<PaddockUsageReading>> => {
    const first = periods[0];
    const last = periods.at(-1);
    if (first === undefined || last === undefined) return [];
    const models = await readRange(agentId, first.from, last.to, signal);
    if (periods.length === 1) return [{ period: first, models }];
    if (models.every((model) => model.requests === 0)) return [];
    if (periods.length <= LEAF_BATCH) {
      return Promise.all(
        periods.map(async (period) => ({
          period,
          models: await readRange(agentId, period.from, period.to, signal),
        })),
      );
    }
    const size = Math.ceil(periods.length / RANGE_SPLIT);
    const parts = await Promise.all(
      Array.from({ length: Math.ceil(periods.length / size) }, (_, index) =>
        readPeriods(agentId, periods.slice(index * size, (index + 1) * size), signal),
      ),
    );
    return parts.flat();
  };

  const agentReadingsAtom = Atom.family((key: string) => {
    const [agentId, windowKey] = JSON.parse(key) as [string, string];
    const window = JSON.parse(windowKey) as UsageSummaryInput;
    return Atom.make((get) =>
      Effect.tryPromise({
        try: (signal) => readPeriods(agentId, paddockUsagePeriods(window), signal),
        catch: toPaddockSessionError,
      }).pipe(
        Effect.map((readings) => ({
          readings,
          readAt: DateTime.formatIso(DateTime.nowUnsafe()),
        })),
        Effect.tapError(() =>
          Effect.sleep(READ_RETRY_MS).pipe(
            Effect.andThen(Effect.sync(() => get.refreshSelf())),
            Effect.forkScoped,
          ),
        ),
      ),
    ).pipe(Atom.setIdleTTL(USAGE_IDLE_TTL_MS), Atom.withLabel(`${input.label}:agent:${key}`));
  });

  const ratesAtom = Atom.family((modelsKey: string) => {
    const models = JSON.parse(modelsKey) as string[];
    return Atom.make((get) =>
      Effect.tryPromise({
        try: () => input.fetchPrices(models),
        catch: toPaddockSessionError,
      }).pipe(
        Effect.orElseSucceed(() => ({ fetchedAt: null, models: {} })),
        Effect.tap((prices) =>
          prices.fetchedAt === null
            ? Effect.sleep(PRICES_RETRY_MS).pipe(
                Effect.andThen(Effect.sync(() => get.refreshSelf())),
                Effect.forkScoped,
              )
            : Effect.void,
        ),
      ),
    ).pipe(Atom.setIdleTTL(USAGE_IDLE_TTL_MS), Atom.withLabel(`${input.label}:rates:${modelsKey}`));
  });

  const usageStatusesAtom = Atom.family((windowKey: string) =>
    Atom.make((get): PaddockUsageStatuses => {
      const agents = get(input.agentDirectoryAtom);
      if (!AsyncResult.isSuccess(agents)) {
        return {
          environments: [],
          agentsLoading: !AsyncResult.isFailure(agents),
          agentsError: AsyncResult.isFailure(agents)
            ? errorMessage(Cause.squash(agents.cause))
            : null,
        };
      }
      const settings = windowKey === AGENT_LIST_ONLY ? null : get(input.priceSettingsAtom);
      const environments = agents.value.map(
        ({ environmentId, agent, displayName }): EnvironmentUsageStatus => {
          const access = get(input.agentAccessAtom(environmentId));
          const base = {
            environmentId,
            label: displayName,
            accessRequests: [],
            isConnected: true,
            canReadUsage: access.canReadUsage || access.isPending,
          };
          if (!access.canReadUsage) {
            return {
              ...base,
              isPending: access.isPending,
              canReadDiagnostics: access.isPending,
              error: null,
              summary: null,
            };
          }
          if (settings === null) {
            return {
              ...base,
              isPending: false,
              canReadDiagnostics: true,
              error: null,
              summary: null,
            };
          }
          const result = get(agentReadingsAtom(JSON.stringify([agent.id, windowKey])));
          const read = Option.getOrNull(AsyncResult.value(result));
          const error = AsyncResult.isFailure(result)
            ? errorMessage(Cause.squash(result.cause))
            : null;
          if (read === null) {
            return {
              ...base,
              isPending: error === null,
              canReadDiagnostics: error === null,
              error,
              summary: null,
            };
          }
          const models = paddockUsageRateModels(read.readings, settings.usageModelAliases);
          const rates =
            models.length === 0
              ? null
              : Option.getOrNull(AsyncResult.value(get(ratesAtom(JSON.stringify(models)))));
          return {
            ...base,
            isPending: result.waiting || (models.length > 0 && rates === null),
            canReadDiagnostics: true,
            error,
            summary: paddockUsageWithSessions(
              paddockUsageSummary({
                agentId: agent.id,
                window: JSON.parse(windowKey) as UsageSummaryInput,
                readings: read.readings,
                readAt: read.readAt,
                prices: {
                  ...settings,
                  fetchedAt: rates?.fetchedAt ?? null,
                  rates: rates?.models ?? {},
                },
              }),
              get(input.agentSessionsAtom(environmentId)) ?? [],
              JSON.parse(windowKey) as UsageSummaryInput,
            ),
          };
        },
      );
      return { environments, agentsLoading: false, agentsError: null };
    }).pipe(Atom.withLabel(`${input.label}:statuses:${windowKey}`)),
  );

  /** Reads every agent's usage over the window again; ended periods keep their first read. */
  const refreshUsage = (registry: AtomRegistry.AtomRegistry, windowKey: string): void => {
    const agents = registry.get(input.agentDirectoryAtom);
    if (!AsyncResult.isSuccess(agents)) return;
    for (const { agent } of agents.value) {
      registry.refresh(agentReadingsAtom(JSON.stringify([agent.id, windowKey])));
    }
  };

  return { usageStatusesAtom, refreshUsage };
}
