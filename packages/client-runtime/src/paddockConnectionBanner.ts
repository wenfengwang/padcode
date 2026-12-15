import type { Connection } from "@paddockai/react";

/**
 * What the banner above an open Paddock thread's composer says: the device is offline, the
 * session's stream is reconnecting, or it ended with an error a retry does not clear.
 */
export type PaddockConnectionBanner = "disconnected" | "reconnecting" | "sync-failed";

export function paddockConnectionBanner(input: {
  readonly connection: Connection | null;
  readonly online: boolean;
}): PaddockConnectionBanner | null {
  const { connection } = input;
  if (connection === null || connection === "deleted") return null;
  if (!input.online) return "disconnected";
  if (connection === "reconnecting") return "reconnecting";
  if (connection === "error") return "sync-failed";
  return null;
}
