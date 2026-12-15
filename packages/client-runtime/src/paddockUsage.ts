import type {
  ModelUsage,
  PaddockClient,
  Session,
  UsageSummary as PaddockUsageSummary,
} from "@paddockai/client";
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
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { AgentEntry } from "./agents/directory.ts";
import { toPaddockSessionError } from "./paddockThreadCommands.ts";

const HOUR_MS = 60 * 60 * 1000;

const isoAt = (instantMs: number) => DateTime.formatIso(DateTime.makeUnsafe(instantMs));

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
}

export function paddockUsageSummary(input: {
  readonly agentId: string;
  readonly window: UsageSummaryInput;
  readonly readings: ReadonlyArray<PaddockUsageReading>;
  readonly readAt: string;
}): UsageSummary {
  const totals = new Map<string, BucketTotals>();
  for (const { period, models } of input.readings) {
    for (const usage of models) {
      if (usage.requests === 0) continue;
      const provider = paddockUsageProvider(usage);
      const key = JSON.stringify([period.day, period.hourStart ?? null, provider, usage.model]);
      const entry = totals.get(key) ?? {
        day: period.day,
        hourStart: period.hourStart,
        provider,
        model: usage.model,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        requests: 0,
      };
      entry.input += usage.usage.inputTokens;
      entry.cacheRead += usage.usage.cacheReadTokens;
      entry.cacheWrite += usage.usage.cacheWriteTokens;
      entry.output += usage.usage.outputTokens;
      entry.requests += usage.requests;
      totals.set(key, entry);
    }
  }
  const buckets = [...totals.values()].map((entry): UsageBucket => ({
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
    costUsd: 0,
    cacheSavingsUsd: 0,
    costSource: "unpriced",
    records: entry.requests,
    unpricedRecords: entry.requests,
    unpricedTokens: entry.input + entry.cacheRead + entry.cacheWrite + entry.output,
    sessions: 0,
  }));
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
    pricing: { status: "unavailable", source: "paddock", fetchedAt: null, knownModels: 0 },
    scanDurationMs: 0,
  };
}

/** One agent's usage in the slot of a T3 environment's. */
export interface EnvironmentUsageStatus {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly isPending: boolean;
  readonly canReadDiagnostics: boolean;
  readonly accessRequests: readonly UsageAccessRequest[];
  readonly isConnected: boolean;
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
  readonly agentSessionsAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<ReadonlyArray<
    Pick<Session, "harness" | "createdAt" | "deleted" | "summary">
  > | null>;
  readonly label: string;
}) {
  const closedPeriodUsage = new Map<string, PaddockUsageSummary>();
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
  ): Promise<PaddockUsageSummary> => {
    const key = JSON.stringify([agentId, from, to]);
    const cached = closedPeriodUsage.get(key);
    if (cached !== undefined) return cached;
    const usage = await limited(() => {
      signal.throwIfAborted();
      return input.client().agent(agentId).usage({ from, to }, { signal });
    });
    if (Date.parse(to) + CLOSED_PERIOD_GRACE_MS <= DateTime.toEpochMillis(DateTime.nowUnsafe())) {
      closedPeriodUsage.set(key, usage);
    }
    return usage;
  };

  const readPeriods = async (
    agentId: string,
    periods: ReadonlyArray<PaddockUsagePeriod>,
    signal: AbortSignal,
  ): Promise<ReadonlyArray<PaddockUsageReading>> => {
    const first = periods[0];
    const last = periods.at(-1);
    if (first === undefined || last === undefined) return [];
    const usage = await readRange(agentId, first.from, last.to, signal);
    if (periods.length === 1) return [{ period: first, models: usage.models }];
    if (usage.models.every((model) => model.requests === 0)) return [];
    if (periods.length <= LEAF_BATCH) {
      return Promise.all(
        periods.map(async (period) => ({
          period,
          models: (await readRange(agentId, period.from, period.to, signal)).models,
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

  const agentUsageAtom = Atom.family((key: string) => {
    const [agentId, windowKey] = JSON.parse(key) as [string, string];
    const window = JSON.parse(windowKey) as UsageSummaryInput;
    return Atom.make(
      Effect.tryPromise({
        try: (signal) => readPeriods(agentId, paddockUsagePeriods(window), signal),
        catch: toPaddockSessionError,
      }).pipe(
        Effect.map((readings): UsageSummary =>
          paddockUsageSummary({
            agentId,
            window,
            readings,
            readAt: DateTime.formatIso(DateTime.nowUnsafe()),
          }),
        ),
      ),
    ).pipe(Atom.setIdleTTL(USAGE_IDLE_TTL_MS), Atom.withLabel(`${input.label}:agent:${key}`));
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
      const environments = agents.value.map(
        ({ environmentId, agent, displayName }): EnvironmentUsageStatus => {
          const base = {
            environmentId,
            label: displayName,
            accessRequests: [],
            isConnected: true,
          };
          if (windowKey === AGENT_LIST_ONLY) {
            return {
              ...base,
              isPending: false,
              canReadDiagnostics: true,
              error: null,
              summary: null,
            };
          }
          const result = get(agentUsageAtom(JSON.stringify([agent.id, windowKey])));
          return {
            ...base,
            isPending: result.waiting || AsyncResult.isInitial(result),
            canReadDiagnostics: !AsyncResult.isFailure(result),
            error: AsyncResult.isFailure(result) ? errorMessage(Cause.squash(result.cause)) : null,
            summary: AsyncResult.isSuccess(result)
              ? paddockUsageWithSessions(
                  result.value,
                  get(input.agentSessionsAtom(environmentId)) ?? [],
                  JSON.parse(windowKey) as UsageSummaryInput,
                )
              : null,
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
      registry.refresh(agentUsageAtom(JSON.stringify([agent.id, windowKey])));
    }
  };

  return { usageStatusesAtom, refreshUsage };
}
