import type { PullRequestStatus } from "../contract/github.ts";

/** How often the tracker looks for pull requests to read. */
export const SWEEP_INTERVAL_MS = 60_000;
/** Pull requests nobody updated for this long are read on the quiet cadence. */
export const QUIET_AFTER_MS = 30 * 60_000;
export const QUIET_READ_INTERVAL_MS = 5 * 60_000;
/** Unreadable pull requests (no access, deleted) are read again on the slow cadence. */
export const SLOW_READ_INTERVAL_MS = 15 * 60_000;
/** A pull request closed this long ago is rarely reopened; it is no longer read. */
export const CLOSED_FINAL_AFTER_MS = 24 * 60 * 60_000;
/** Checks still pending this long after the last change are read on the quiet cadence. */
export const PENDING_CHECKS_WINDOW_MS = 60 * 60_000;
const FAILED_READ_BACKOFF_MS = 60_000;

export interface TrackedPullRequest {
  readonly status: PullRequestStatus | null;
  readonly missing: boolean;
  readonly readAt: number | null;
  readonly changedAt: number | null;
  readonly retryAt: number | null;
}

const since = (iso: string | null, now: number) => {
  if (iso === null) return undefined;
  const at = Date.parse(iso);
  return Number.isNaN(at) ? undefined : now - at;
};

/**
 * Whether a linked pull request is due for a read at `now`. Open pull requests with recent
 * activity or running checks are read on every sweep, quiet ones every few minutes, closed ones
 * slowly for a day; merged ones are final.
 */
export function isDue(pr: TrackedPullRequest, now: number): boolean {
  if (pr.retryAt !== null && pr.retryAt > now) return false;
  if (pr.readAt === null) return true;
  const sinceRead = now - pr.readAt;
  if (pr.missing || pr.status === null) return sinceRead >= SLOW_READ_INTERVAL_MS;
  switch (pr.status.state) {
    case "merged":
      return false;
    case "closed": {
      const closedFor = since(pr.status.closedAt, now);
      if (closedFor !== undefined && closedFor >= CLOSED_FINAL_AFTER_MS) return false;
      return sinceRead >= SLOW_READ_INTERVAL_MS;
    }
    case "open": {
      const changedFor = pr.changedAt === null ? 0 : now - pr.changedAt;
      if (pr.status.checks === "pending" && changedFor < PENDING_CHECKS_WINDOW_MS) return true;
      const idleFor = since(pr.status.updatedAt, now);
      const quiet = idleFor !== undefined && idleFor >= QUIET_AFTER_MS;
      return !quiet || sinceRead >= QUIET_READ_INTERVAL_MS;
    }
  }
}

/** The wait after the `failures`-th failed read in a row: one sweep, then doubling. */
export const retryDelay = (failures: number) =>
  Math.min(FAILED_READ_BACKOFF_MS * 2 ** Math.max(0, failures - 1), SLOW_READ_INTERVAL_MS);

/** Whether a new read changes what the client shows; the sync time alone does not. */
export const statusChanged = (before: PullRequestStatus | null, after: PullRequestStatus) =>
  before === null ||
  (Object.keys(after) as Array<keyof PullRequestStatus>).some(
    (key) => key !== "syncedAt" && before[key] !== after[key],
  );
