import { beforeEach, expect, it } from "@effect/vitest";
import type { VoiceConfig } from "@t3tools/padcode-api/contract/voice";
import * as Effect from "effect/Effect";
import { type Atom, type AsyncResult, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
  fetchVoiceConfig: vi.fn<() => Promise<VoiceConfig>>(),
  fetchVoiceModels: vi.fn<() => Promise<ReadonlyArray<{ id: string; name: string }>>>(),
  saveVoiceConfig: vi.fn(),
  deleteVoiceConfig: vi.fn(),
}));

vi.mock("../padcodeApi", () => ({ ...api, toPadcodeApiError: (cause: unknown) => cause }));
vi.mock("../padcodeEvents", () => ({ subscribePadcodeEvents: vi.fn(() => () => {}) }));

import { subscribePadcodeEvents } from "../padcodeEvents";
import { appAtomRegistry } from "./atom-registry";
import {
  configuredVoiceAtom,
  startVoiceConfigSync,
  voiceConfigAtom,
  voiceModelsAtom,
} from "./voiceConfig";

const openai: VoiceConfig = {
  configured: true,
  provider: "openai",
  model: "gpt-transcribe",
  maskedKey: "••••abcd",
  revision: "revision-1",
};

const settled = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) => AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });

beforeEach(() => {
  api.fetchVoiceConfig.mockReset();
  api.fetchVoiceModels.mockReset();
});

it("does not interrupt a permission prompt on a normal resume, but disarms when the key is removed", async () => {
  expect(appAtomRegistry.get(configuredVoiceAtom)).toBeNull();
  expect(api.fetchVoiceConfig).not.toHaveBeenCalled();
  api.fetchVoiceConfig.mockResolvedValueOnce(openai).mockResolvedValueOnce({ ...openai });
  const stop = startVoiceConfigSync("user-1");
  const loaded = Promise.withResolvers<void>();
  const changes = vi.fn(() => loaded.resolve());
  const unmount = appAtomRegistry.subscribe(voiceConfigAtom, changes);
  try {
    await loaded.promise;
    const [listener] = vi.mocked(subscribePadcodeEvents).mock.lastCall!;
    expect(appAtomRegistry.get(configuredVoiceAtom)).toEqual(openai);
    changes.mockClear();
    await listener.onResume!();
    expect(api.fetchVoiceConfig).toHaveBeenCalledTimes(2);
    expect(changes).not.toHaveBeenCalled();
    api.fetchVoiceConfig.mockResolvedValueOnce({
      configured: false,
      provider: null,
      model: null,
      maskedKey: null,
    });
    await listener.onEvent!({ type: "voice.changed" }, 2);
    expect(appAtomRegistry.get(configuredVoiceAtom)).toBeNull();
  } finally {
    unmount();
    stop();
  }
});

it.effect("loads the OpenRouter catalog only when asked for it", () =>
  Effect.gen(function* () {
    const registry = AtomRegistry.make();
    const models = [{ id: "openai/whisper-1", name: "Whisper" }];
    api.fetchVoiceModels.mockResolvedValueOnce(models);

    expect(yield* settled(registry, voiceModelsAtom(null))).toBeNull();
    expect(api.fetchVoiceModels).not.toHaveBeenCalled();
    expect(yield* settled(registry, voiceModelsAtom("user-1"))).toEqual(models);
    expect(api.fetchVoiceModels).toHaveBeenCalledOnce();
  }),
);
