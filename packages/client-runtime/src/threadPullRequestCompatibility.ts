import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts";
import type { EnvironmentThreadShell } from "./state/models.ts";

/** "unsupported" until the environment's server config has loaded, or where it links none. */
export function threadPullRequestLinkMode(
  capabilities: ExecutionEnvironmentCapabilities | null | undefined,
) {
  return capabilities && capabilities.threadPullRequestLinking !== false
    ? ("multiple" as const)
    : ("unsupported" as const);
}

/** The server refuses new watches on settled, archived, and subagent threads. */
export function canStartThreadPullRequestWatch(
  thread: Pick<EnvironmentThreadShell, "archivedAt" | "settledAt" | "settledOverride" | "lineage">,
): boolean {
  return (
    thread.archivedAt === null &&
    thread.settledAt === null &&
    thread.settledOverride !== "settled" &&
    thread.lineage.relationshipToParent !== "subagent"
  );
}
