import type { VoiceConfig, VoiceConfigInput } from "@t3tools/padcode-api/contract/voice";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { createVoiceConfigStore } from "./index.ts";

const empty: VoiceConfig = { configured: false, provider: null, model: null, maskedKey: null };
const saved: VoiceConfig = {
  configured: true,
  provider: "openai",
  model: "whisper-1",
  maskedKey: "••••abcd",
  revision: "first-key",
};

function device() {
  const registry = AtomRegistry.make();
  const fetch = vi.fn<(signal: AbortSignal) => Promise<VoiceConfig>>().mockResolvedValue(empty);
  const save = vi
    .fn<(input: VoiceConfigInput, signal: AbortSignal) => Promise<VoiceConfig>>()
    .mockResolvedValue(saved);
  const remove = vi.fn<(signal: AbortSignal) => Promise<void>>().mockResolvedValue(undefined);
  const subscribe = vi.fn<Parameters<typeof createVoiceConfigStore>[0]["subscribe"]>(
    () => () => {},
  );
  const store = createVoiceConfigStore({ registry, fetch, save, remove, subscribe });
  const read = () => {
    const current = registry.get(store.configAtom);
    return AsyncResult.isSuccess(current) ? current.value : current._tag;
  };
  const events = () => subscribe.mock.lastCall![0];
  return { store, fetch, save, remove, events, read };
}

it("loads without a live stream and takes the last invalidation, even over a late read", async () => {
  const { store, fetch, events, read } = device();
  const stale = Promise.withResolvers<VoiceConfig>();
  fetch.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(saved);
  const stop = store.start("first");
  expect(read()).toBe("Initial");
  expect(fetch).toHaveBeenCalledOnce();
  await events().onLoad();
  stale.resolve(empty);
  await stale.promise;
  expect(read()).toEqual(saved);
  const before = read();
  fetch.mockResolvedValueOnce({ ...saved });
  await events().onResume();
  expect(read()).toBe(before);
  const sameSuffix = { ...saved, revision: "replacement-key" };
  fetch.mockResolvedValueOnce(sameSuffix);
  await events().onEvent({ type: "voice.changed" });
  expect(read()).toEqual(sameSuffix);
  fetch.mockRejectedValueOnce(new Error("offline"));
  await events().onEvent({ type: "voice.changed" });
  expect(read()).toBe("Failure");
  await store.refresh();
  expect(read()).toEqual(empty);
  stop();
  expect(read()).toBeNull();
});

it("serializes saves and deletion, and reconciles an event arriving during a write", async () => {
  const { store, fetch, save, remove, read, events } = device();
  const initial = Promise.withResolvers<VoiceConfig>();
  const saving = Promise.withResolvers<VoiceConfig>();
  const deleted = Promise.withResolvers<void>();
  const removing = Promise.withResolvers<void>();
  fetch.mockReturnValueOnce(initial.promise);
  save.mockReturnValueOnce(saving.promise);
  remove.mockImplementationOnce(() => {
    removing.resolve();
    return deleted.promise;
  });
  store.start("first");
  const change = store.update({ provider: "openai", apiKey: "new-key" });
  const clear = store.update(null);
  await Promise.resolve();
  expect(remove).not.toHaveBeenCalled();
  saving.resolve(saved);
  await change;
  await removing.promise;
  const remote = { ...saved, model: "second" };
  fetch.mockResolvedValueOnce(remote);
  const reloaded = events().onEvent({ type: "voice.changed" });
  deleted.resolve();
  await clear;
  await reloaded;
  initial.resolve(empty);
  await initial.promise;
  expect(read()).toEqual(remote);
  save.mockRejectedValueOnce(new Error("refused"));
  await expect(store.update({ provider: "xai" })).rejects.toThrow("refused");
  expect(read()).toEqual(remote);
  await store.update(null);
  expect(read()).toEqual(empty);
});

it("aborts pending requests and rejects queued changes when the account ends", async () => {
  const { store, fetch, save, remove, events, read } = device();
  const saving = Promise.withResolvers<VoiceConfig>();
  save.mockReturnValueOnce(saving.promise);
  const stopFirst = store.start("first");
  const previous = events();
  const change = store.update({ provider: "openai", apiKey: "first-key" });
  const queued = store.update(null);
  await Promise.resolve();
  const loading = Promise.withResolvers<VoiceConfig>();
  fetch.mockReturnValueOnce(loading.promise);
  store.start("second");
  expect(save.mock.calls[0]![1].aborted).toBe(true);
  stopFirst();
  saving.resolve(saved);
  await expect(change).rejects.toThrow();
  await expect(queued).rejects.toThrow();
  expect(remove).not.toHaveBeenCalled();
  await previous.onEvent({ type: "voice.changed" });
  expect(read()).toBe("Initial");
  store.clear();
  expect(fetch.mock.lastCall![0].aborted).toBe(true);
  loading.resolve(saved);
  await loading.promise;
  expect(read()).toBeNull();
  await expect(store.update(null)).rejects.toThrow();
});
