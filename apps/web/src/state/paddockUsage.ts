import type { UsageSummary as PaddockUsageSummary } from "@paddockai/client";
import { toPaddockSessionError } from "@t3tools/client-runtime/paddock-thread-commands";
import {
  paddockUsagePeriods,
  paddockUsageSummary,
  type PaddockUsagePeriod,
} from "@t3tools/client-runtime/paddock-usage";
import type { UsageSummary, UsageSummaryInput } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import type { EnvironmentUsageStatus } from "../components/usage/usageStatus";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentDisplayName, agentEnvironmentsAtom } from "./agents";
import { readPaddockClient } from "./paddockClient";

const MAX_READS_IN_FLIGHT = 6;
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

async function readPeriod(
  agentId: string,
  period: PaddockUsagePeriod,
  signal: AbortSignal,
): Promise<PaddockUsageSummary> {
  const key = JSON.stringify([agentId, period.from, period.to]);
  const cached = closedPeriodUsage.get(key);
  if (cached !== undefined) return cached;
  const usage = await limited(() => {
    signal.throwIfAborted();
    return readPaddockClient()
      .agent(agentId)
      .usage({ from: period.from, to: period.to }, { signal });
  });
  if (Date.parse(period.to) + CLOSED_PERIOD_GRACE_MS <= Date.now()) {
    closedPeriodUsage.set(key, usage);
  }
  return usage;
}

const agentUsageAtom = Atom.family((key: string) => {
  const [agentId, windowKey] = JSON.parse(key) as [string, string];
  const window = JSON.parse(windowKey) as UsageSummaryInput;
  return Atom.make(
    Effect.forEach(
      paddockUsagePeriods(window),
      (period) =>
        Effect.tryPromise({
          try: (signal) => readPeriod(agentId, period, signal),
          catch: toPaddockSessionError,
        }).pipe(Effect.map((usage) => ({ period, models: usage.models }))),
      { concurrency: MAX_READS_IN_FLIGHT },
    ).pipe(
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
    const agents = get(agentEnvironmentsAtom);
    if (!AsyncResult.isSuccess(agents)) {
      return {
        environments: [],
        agentsLoading: !AsyncResult.isFailure(agents),
        agentsError: AsyncResult.isFailure(agents)
          ? errorMessage(Cause.squash(agents.cause))
          : null,
      };
    }
    const environments = agents.value.map(({ environmentId, agent }): EnvironmentUsageStatus => {
      const base = {
        environmentId,
        label: agentDisplayName(agent),
        accessRequests: [],
        isConnected: true,
      };
      if (windowKey === AGENT_LIST_ONLY) {
        return { ...base, isPending: false, canReadDiagnostics: true, error: null, summary: null };
      }
      const result = get(agentUsageAtom(JSON.stringify([agent.id, windowKey])));
      return {
        ...base,
        isPending: result.waiting || AsyncResult.isInitial(result),
        canReadDiagnostics: !AsyncResult.isFailure(result),
        error: AsyncResult.isFailure(result) ? errorMessage(Cause.squash(result.cause)) : null,
        summary: AsyncResult.isSuccess(result) ? result.value : null,
      };
    });
    return { environments, agentsLoading: false, agentsError: null };
  }).pipe(Atom.withLabel(`paddock-usage-statuses:${windowKey}`)),
);

export function refreshPaddockUsage(windowKey: string): void {
  const agents = appAtomRegistry.get(agentEnvironmentsAtom);
  if (!AsyncResult.isSuccess(agents)) return;
  for (const { agent } of agents.value) {
    appAtomRegistry.refresh(agentUsageAtom(JSON.stringify([agent.id, windowKey])));
  }
}
