import { beforeEach, expect, it } from "@effect/vitest";
import type { VoiceConfig } from "@t3tools/padcode-api/contract/voice";
import * as Effect from "effect/Effect";
import { type Atom, type AsyncResult, AtomRegistry } from "effect/reactivity";
import { vi } from "vite-plus/test";

const api = vi.hoisted(() => ({
  fetchVoiceConfig: vi.fn<() => Promise<VoiceConfig>>(),
  fetchVoiceModels: vi.fn<() => Promise<ReadonlyArray<{ id: string; name: string }>>>(),
}));

vi.mock("../padcodeApi", () => ({ ...api, toPadcodeApiError: (cause: unknown) => cause }));
vi.mock("./padcodeAuthState", async () => {
  const { Atom } = await import("effect/reactivity");
  return { padcodeUserIdAtom: Atom.make<string | null>(null) };
});

import { padcodeUserIdAtom } from "./padcodeAuthState";
import { voiceConfigAtom, voiceModelsAtom } from "./voiceConfig";

const signedInUser = padcodeUserIdAtom as Atom.Writable<string | null>;
const openai: VoiceConfig = {
  configured: true,
  provider: "openai",
  model: "gpt-transcribe",
  maskedKey: "••••abcd",
};

const settled = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) => AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });

beforeEach(() => {
  api.fetchVoiceConfig.mockReset();
  api.fetchVoiceModels.mockReset();
});

it.effect("reads the signed-in user's voice config and nothing while signed out", () =>
  Effect.gen(function* () {
    const registry = AtomRegistry.make();
    const unmount = registry.mount(voiceConfigAtom);
    yield* Effect.addFinalizer(() => Effect.sync(unmount));

    expect(yield* settled(registry, voiceConfigAtom)).toBeNull();
    expect(api.fetchVoiceConfig).not.toHaveBeenCalled();

    api.fetchVoiceConfig.mockResolvedValueOnce(openai);
    registry.set(signedInUser, "user-1");
    expect(yield* settled(registry, voiceConfigAtom)).toEqual(openai);

    api.fetchVoiceConfig.mockResolvedValueOnce({
      configured: false,
      provider: null,
      model: null,
      maskedKey: null,
    });
    registry.set(signedInUser, "user-2");
    expect(yield* settled(registry, voiceConfigAtom)).toMatchObject({ configured: false });
    expect(api.fetchVoiceConfig).toHaveBeenCalledTimes(2);
  }).pipe(Effect.scoped),
);

it.effect("loads the OpenRouter catalog only when asked for it", () =>
  Effect.gen(function* () {
    const registry = AtomRegistry.make();
    const models = [{ id: "openai/whisper-1", name: "Whisper" }];
    api.fetchVoiceModels.mockResolvedValueOnce(models);

    expect(yield* settled(registry, voiceModelsAtom(false))).toBeNull();
    expect(api.fetchVoiceModels).not.toHaveBeenCalled();
    expect(yield* settled(registry, voiceModelsAtom(true))).toEqual(models);
    expect(api.fetchVoiceModels).toHaveBeenCalledOnce();
  }),
);
