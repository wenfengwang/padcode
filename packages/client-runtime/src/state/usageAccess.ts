import { mFallback, msg } from "gt-i18n";
import type { M } from "gt-i18n";

/** What usage access lets T3 Code read for an agent, as the short note beside its switch. */
export function usageAccessReadsLabel(driver: string, resolve: M = mFallback): string {
  switch (driver) {
    case "claudeAgent":
    case "grok":
      return resolve(msg("Session history and sign-in"));
    case "opencode":
      return resolve(msg("Usage database and Go key"));
    case "antigravity":
      return resolve(msg("Conversation history"));
    case "cursor":
      return resolve(msg("Account usage from Cursor"));
    default:
      return resolve(msg("Session history"));
  }
}
