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

const READ_CONCURRENCY = 6;
const CLOSED_PERIOD_GRACE_MS = 5 * 60_000;
const USAGE_IDLE_TTL_MS = 5 * 60_000;

const closedPeriodReads = new Map<string, Promise<PaddockUsageSummary>>();

function readPeriod(
  agentId: string,
  period: PaddockUsagePeriod,
  signal: AbortSignal,
): Promise<PaddockUsageSummary> {
  const read = () =>
    readPaddockClient().agent(agentId).usage({ from: period.from, to: period.to }, { signal });
  if (Date.parse(period.to) + CLOSED_PERIOD_GRACE_MS > Date.now()) return read();
  const key = JSON.stringify([agentId, period.from, period.to]);
  const cached = closedPeriodReads.get(key);
  if (cached !== undefined) return cached;
  const pending = read();
  closedPeriodReads.set(key, pending);
  pending.catch(() => closedPeriodReads.delete(key));
  return pending;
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
      { concurrency: READ_CONCURRENCY },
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

/** Each Padcode agent's usage over the window, as the usage page's environments. */
export const paddockUsageStatusesAtom = Atom.family((windowKey: string) =>
  Atom.make((get): ReadonlyArray<EnvironmentUsageStatus> => {
    const agents = get(agentEnvironmentsAtom);
    if (!AsyncResult.isSuccess(agents)) return [];
    return agents.value.map(({ environmentId, agent }) => {
      const result = get(agentUsageAtom(JSON.stringify([agent.id, windowKey])));
      return {
        environmentId,
        label: agentDisplayName(agent),
        isPending: result.waiting || AsyncResult.isInitial(result),
        canReadDiagnostics: true,
        accessRequests: [],
        isConnected: true,
        error: AsyncResult.isFailure(result) ? usageErrorMessage(Cause.squash(result.cause)) : null,
        summary: AsyncResult.isSuccess(result) ? result.value : null,
      };
    });
  }).pipe(Atom.withLabel(`paddock-usage-statuses:${windowKey}`)),
);

function usageErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function refreshPaddockUsage(windowKey: string): void {
  const agents = appAtomRegistry.get(agentEnvironmentsAtom);
  if (!AsyncResult.isSuccess(agents)) return;
  for (const { agent } of agents.value) {
    appAtomRegistry.refresh(agentUsageAtom(JSON.stringify([agent.id, windowKey])));
  }
}
