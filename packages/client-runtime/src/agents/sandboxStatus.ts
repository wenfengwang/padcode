// @effect-diagnostics globalDate:off - The retry time is shown in the viewer's local time.
import { mFallback, msg, type M } from "gt-i18n";

import type { EnvironmentConnectionPhase } from "../connection/presentation.ts";
import type { AgentSandboxStatus } from "../state/paddockSandbox.ts";

/** The dot beside an agent's status: none for an unknown status. */
export type AgentSandboxTone = "success" | "muted" | "warning" | "danger" | "none";

export interface AgentSandboxLabel {
  readonly text: string;
  readonly tone: AgentSandboxTone;
}

/** The one label of an agent's sandbox status, for settings pages and every picker. */
export function agentSandboxLabel(
  status: AgentSandboxStatus,
  resolve: M = mFallback,
): AgentSandboxLabel {
  switch (status.state) {
    case "awake":
      return { text: resolve(msg("Awake")), tone: "success" };
    case "asleep":
      return { text: resolve(msg("Sleeping")), tone: "muted" };
    case "lost":
      return { text: resolve(msg("Sandbox lost")), tone: "danger" };
    case "unknown":
      return { text: resolve(msg("Status unknown")), tone: "none" };
    case "wakeFailed": {
      const { failure } = status;
      const forking = failure.reason === "forking";
      return {
        text: [
          forking ? resolve(msg("Forking")) : resolve(msg("Wake failed")),
          failure.message,
          failure.retryAt === null ? "" : new Date(failure.retryAt).toLocaleTimeString(),
        ]
          .filter(Boolean)
          .join(" · "),
        tone: forking ? "warning" : "danger",
      };
    }
  }
}

/**
 * The T3 connection phase an agent's status stands for. A sleeping or lost sandbox is not a T3
 * disconnection: a user action wakes it. Only a failed wake is an error.
 */
export function agentConnectionPhase(status: AgentSandboxStatus): EnvironmentConnectionPhase {
  return status.state === "wakeFailed" ? "error" : "connected";
}
