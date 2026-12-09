import type { Connection } from "@paddockai/react";
import { msg } from "gt-react";

import { m, type MessageResolver } from "./i18n/messages";

export type ThreadSyncPhase = "loading" | "syncing" | "failed";

export function paddockThreadSyncPhase(connection: Connection | null): ThreadSyncPhase | null {
  switch (connection) {
    case "connecting":
      return "loading";
    case "reconnecting":
      return "syncing";
    case "error":
      return "failed";
    default:
      return null;
  }
}

export function threadSyncLabel(phase: ThreadSyncPhase, resolve: MessageResolver = m): string {
  switch (phase) {
    case "loading":
      return resolve(msg("Loading messages..."));
    case "syncing":
      return resolve(msg("Syncing messages..."));
    case "failed":
      return resolve(msg("Could not sync messages"));
  }
}
