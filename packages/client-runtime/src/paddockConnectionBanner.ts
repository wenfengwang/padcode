import type { Connection } from "@paddockai/react";

/**
 * What the banner above an open Paddock thread's composer says: the device is offline, the
 * session's stream is reconnecting, or it ended with an error a retry does not clear.
 */
export type PaddockConnectionBanner = "disconnected" | "reconnecting" | "sync-failed";

/** Reopening a retained snapshot also reports reconnecting, but without a retry delay. */
export function isPaddockSessionCatchUp(connection: Connection, retryInMs: number | null) {
  return connection === "reconnecting" && retryInMs === null;
}

export function paddockConnectionBanner(input: {
  readonly connection: Connection | null;
  readonly retryInMs: number | null;
  readonly online: boolean;
}): PaddockConnectionBanner | null {
  const { connection } = input;
  if (connection === null || connection === "deleted") return null;
  if (!input.online) return "disconnected";
  if (isPaddockSessionCatchUp(connection, input.retryInMs)) return null;
  if (connection === "reconnecting") return "reconnecting";
  if (connection === "error") return "sync-failed";
  return null;
}
