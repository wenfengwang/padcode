import * as Schema from "effect/Schema";
import { randomUUID } from "../lib/utils";
import { useLocalStorage, writeLocalStorageValue } from "../hooks/useLocalStorage";

const CLEANUP_KEY = "t3code:voice-cleanup-grant:v1";
const CleanupGrant = Schema.NullOr(Schema.String);

export function useCleanupGrant() {
  return useLocalStorage(CLEANUP_KEY, null, CleanupGrant)[0];
}
export function chooseTranscriptCleanup(enabled: boolean) {
  writeLocalStorageValue(CLEANUP_KEY, enabled ? randomUUID() : null, null, CleanupGrant);
}
