import { useEffect, useSyncExternalStore } from "react";

import type { VoiceConfig } from "@t3tools/padcode-api/contract/voice";

import {
  deleteVoiceConfig,
  fetchVoiceConfig,
  saveVoiceConfig,
  toPadcodeApiError,
} from "../padcodeApi";

type VoiceConfigState = {
  readonly config: VoiceConfig | null;
  readonly error: string | null;
};

let state: VoiceConfigState = { config: null, error: null };
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();

function publish(next: VoiceConfigState) {
  state = next;
  for (const listener of listeners) listener();
}

export function refreshVoiceConfig(): Promise<void> {
  loading ??= fetchVoiceConfig()
    .then(
      (config) => publish({ config, error: null }),
      (cause: unknown) => publish({ ...state, error: toPadcodeApiError(cause).message }),
    )
    .finally(() => {
      loading = null;
    });
  return loading;
}

export async function updateVoiceConfig(input: Parameters<typeof saveVoiceConfig>[0]) {
  publish({ config: await saveVoiceConfig(input), error: null });
}

export async function clearVoiceConfig() {
  await deleteVoiceConfig();
  publish({
    config: { configured: false, provider: null, model: null, maskedKey: null },
    error: null,
  });
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useVoiceConfig(): VoiceConfigState {
  const current = useSyncExternalStore(subscribe, () => state);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the server-held voice config, again on each mount until a load succeeds
  useEffect(() => {
    if (state.config === null) void refreshVoiceConfig();
  }, []);
  return current;
}
