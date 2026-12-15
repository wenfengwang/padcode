import type { UsageSummary as PaddockUsageSummary } from "@paddockai/client";
import { toPaddockSessionError } from "@t3tools/client-runtime/paddock-thread-commands";
import {
  paddockUsagePeriods,
  paddockUsageSummary,
  paddockUsageWithSessions,
  type PaddockUsagePeriod,
  type PaddockUsageReading,
} from "@t3tools/client-runtime/paddock-usage";
import type { UsageSummary, UsageSummaryInput } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentUsageStatus } from "../components/usage/usageStatus";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentDirectoryAtom } from "./agents";
import { readPaddockClient } from "./paddockClient";
import { agentSessionsAtom } from "./paddockSessions";

const MAX_READS_IN_FLIGHT = 6;
const RANGE_SPLIT = 4;
const LEAF_BATCH = 2 * RANGE_SPLIT;
const CLOSED_PERIOD_GRACE_MS = 5 * 60_000;
const USAGE_IDLE_TTL_MS = 5 * 60_000;

export const AGENT_LIST_ONLY = "";

export interface PaddockUsageStatuses {
  readonly environments: ReadonlyArray<EnvironmentUsageStatus>;
  readonly agentsLoading: boolean;
  readonly agentsError: string | null;
}

const closedPeriodUsage = new Map<string, PaddockUsageSummary>();
const readQueue: Array<() => void> = [];
let readsInFlight = 0;

async function limited<A>(read: () => Promise<A>): Promise<A> {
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
}

async function readRange(
  agentId: string,
  from: string,
  to: string,
  signal: AbortSignal,
): Promise<PaddockUsageSummary> {
  const key = JSON.stringify([agentId, from, to]);
  const cached = closedPeriodUsage.get(key);
  if (cached !== undefined) return cached;
  const usage = await limited(() => {
    signal.throwIfAborted();
    return readPaddockClient().agent(agentId).usage({ from, to }, { signal });
  });
  if (Date.parse(to) + CLOSED_PERIOD_GRACE_MS <= Date.now()) {
    closedPeriodUsage.set(key, usage);
  }
  return usage;
}

/**
 * Reads the periods as one range and splits only the ranges that had model calls, so empty days
 * and hours cost no read of their own.
 */
async function readPeriods(
  agentId: string,
  periods: ReadonlyArray<PaddockUsagePeriod>,
  signal: AbortSignal,
): Promise<ReadonlyArray<PaddockUsageReading>> {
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
}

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
  ).pipe(Atom.setIdleTTL(USAGE_IDLE_TTL_MS), Atom.withLabel(`paddock-usage:${key}`));
});

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const paddockUsageStatusesAtom = Atom.family((windowKey: string) =>
  Atom.make((get): PaddockUsageStatuses => {
    const agents = get(agentDirectoryAtom);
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
                get(agentSessionsAtom(environmentId)) ?? [],
                JSON.parse(windowKey) as UsageSummaryInput,
              )
            : null,
        };
      },
    );
    return { environments, agentsLoading: false, agentsError: null };
  }).pipe(Atom.withLabel(`paddock-usage-statuses:${windowKey}`)),
);

export function refreshPaddockUsage(windowKey: string): void {
  const agents = appAtomRegistry.get(agentDirectoryAtom);
  if (!AsyncResult.isSuccess(agents)) return;
  for (const { agent } of agents.value) {
    appAtomRegistry.refresh(agentUsageAtom(JSON.stringify([agent.id, windowKey])));
  }
}
