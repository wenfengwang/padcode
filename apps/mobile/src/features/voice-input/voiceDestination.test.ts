import { DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS, EnvironmentId } from "@t3tools/contracts";
import { DEFAULT_USER_SETTINGS } from "@t3tools/client-runtime/user-settings";
import type { VoiceConfig } from "@t3tools/padcode-api/contract/voice";
import { decodeSpeechPcmRequest } from "@t3tools/shared/speech";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { setPadcodeBearerToken } from "../../padcodeApi";
import { subscribePadcodeEvents } from "../../padcodeEvents";
import { appAtomRegistry } from "../../state/atom-registry";
import { padcodeUserIdAtom } from "../../state/padcodeAuthState";
import { clearUserSettings, startUserSettingsSync } from "../../state/userSettings";
import { voiceConfigAtom } from "../../state/voiceConfig";
import { chooseVoiceDestination, voiceGrantAtom, voiceRouteAtom } from "./voiceDestination";
import { readVoiceGrant } from "./voiceGrantStorage";

const mocks = vi.hoisted(() => ({
  read: vi.fn<() => Promise<string | null>>(async () => null),
  write: vi.fn(),
  markerRead: vi.fn<() => string>(),
  markerWrite: vi.fn<(id: string) => void>(),
  fetch: vi.fn<typeof fetch>(),
}));
vi.mock("../../padcodeEvents", () => ({ subscribePadcodeEvents: vi.fn(() => () => {}) }));
vi.mock("../../state/voiceConfig", () => ({
  voiceConfigAtom: Atom.make(AsyncResult.initial()).pipe(Atom.keepAlive),
}));
vi.mock("../../state/padcodeAuthState", () => ({
  padcodeUserIdAtom: Atom.make<string | null>(null).pipe(Atom.keepAlive),
}));
vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({ decodeRecording: async () => new Uint8Array([0, 0]) }),
}));
vi.mock("expo-file-system", () => ({
  Paths: { document: "file:///app/" },
  File: class {
    textSync = mocks.markerRead;
    writeSync = mocks.markerWrite;
    write(id: string) {
      return Promise.resolve().then(() => mocks.markerWrite(id));
    }
  },
}));
vi.mock("expo-secure-store", () => ({
  getItemAsync: mocks.read,
  setItem: mocks.write,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 6,
}));
vi.mock("../../lib/uuid", () => {
  let nextGrant = 0;
  return { uuidv4: () => `test-grant-${++nextGrant}` };
});
vi.mock("../../lib/protectedData", () => ({ whenProtectedDataAvailable: async () => {} }));

it.each(["secure store", "marker"])(
  "revokes across restarts when writing the %s fails",
  async (failedStore) => {
    let saved: string | null = null;
    let marker = "";
    mocks.read.mockImplementation(async () => saved);
    mocks.write.mockImplementation((_key: string, value: string) => {
      saved = value;
    });
    mocks.markerRead.mockImplementation(() => marker);
    mocks.markerWrite.mockImplementation((id) => {
      marker = id;
    });
    const host = EnvironmentId.make("my-server");
    try {
      chooseVoiceDestination(host);
      expect(marker).toBe(appAtomRegistry.get(voiceGrantAtom)?.id);
      expect((await readVoiceGrant())?.destination.environmentId).toBe(host);
      mocks.markerRead.mockReturnValueOnce("");
      expect(await readVoiceGrant()).toBeNull();
      const old = { saved, marker };
      const failedWrite = failedStore === "secure store" ? mocks.write : mocks.markerWrite;
      failedWrite.mockImplementationOnce(() => {
        throw new Error("storage unavailable");
      });
      chooseVoiceDestination(null);
      expect(failedStore === "secure store" ? saved : marker).toBe(
        failedStore === "secure store" ? old.saved : old.marker,
      );
      expect(await readVoiceGrant()).toBeNull();
      chooseVoiceDestination(host);
      failedWrite.mockImplementationOnce(() => {
        throw new Error("storage unavailable");
      });
      expect(() => chooseVoiceDestination(EnvironmentId.make("other-host"))).toThrow();
      expect(appAtomRegistry.get(voiceGrantAtom)).toBeNull();
      expect(await readVoiceGrant()).toBeNull();
    } finally {
      mocks.read.mockReset();
      mocks.write.mockReset();
      mocks.markerRead.mockReset();
      mocks.markerWrite.mockReset();
      appAtomRegistry.reset();
    }
  },
);

const signedInUser = padcodeUserIdAtom as Atom.Writable<string | null>;
const configure = (config: VoiceConfig) =>
  appAtomRegistry.set(voiceConfigAtom, AsyncResult.success(config));
const openai = {
  configured: true,
  provider: "openai",
  model: "gpt-transcribe",
  maskedKey: "••••abcd",
  revision: "recording-revision",
} as const;

function signIn() {
  vi.stubGlobal("fetch", mocks.fetch);
  vi.stubEnv("EXPO_PUBLIC_PADCODE_API_URL", "https://api.padcode.test");
  setPadcodeBearerToken("user-1-token");
  const unmount = appAtomRegistry.mount(voiceRouteAtom);
  appAtomRegistry.set(signedInUser, "user-1");
  const stop = startUserSettingsSync("user-1");
  const [{ onEvent }] = vi.mocked(subscribePadcodeEvents).mock.lastCall!;
  return {
    settings: (cursor: number, patch: Partial<typeof DEFAULT_USER_SETTINGS> = {}) =>
      onEvent!(
        { type: "settings.changed", settings: { ...DEFAULT_USER_SETTINGS, ...patch } },
        cursor,
      ),
    [Symbol.dispose]() {
      stop();
      clearUserSettings();
      unmount();
      appAtomRegistry.reset();
      setPadcodeBearerToken(null);
      mocks.fetch.mockReset();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    },
  };
}

it("posts the recording's provider revision with the latest account language and personal dictionary", async () => {
  using user = signIn();
  configure(openai);
  user.settings(1, { speechLanguage: "fr" });
  const transcriber = appAtomRegistry.get(voiceRouteAtom)!.transcriber!;
  const options = { signal: new AbortController().signal };
  const recording = await transcriber.prepare(options);
  const speechCustomWords = [{ term: "Padcode", aliases: ["pad coat"] }];
  user.settings(2, { speechLanguage: "zh", speechCustomWords, language: "de" });
  expect(appAtomRegistry.get(voiceRouteAtom)?.transcriber).toBe(transcriber);
  mocks.fetch.mockResolvedValueOnce(Response.json({ text: "hello" }));
  await expect(recording.transcribe("file:///voice.m4a", options)).resolves.toBe("hello");
  const [url, request] = mocks.fetch.mock.lastCall!;
  expect(url).toBe("https://api.padcode.test/voice/transcribe");
  expect(request?.method).toBe("POST");
  expect(request?.headers).toMatchObject({
    authorization: "Bearer user-1-token",
    "x-padcode-voice-revision": openai.revision,
  });
  expect(request?.signal).toBe(options.signal);
  expect(decodeSpeechPcmRequest(request?.body as Uint8Array).options).toEqual({
    ...DEFAULT_SPEECH_TRANSCRIPTION_OPTIONS,
    speechLanguage: "zh",
    speechCustomWords,
  });
});

it("keeps the mic discoverable without recording until account preferences and a provider are ready", () => {
  expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
  using user = signIn();
  configure(openai);
  expect(appAtomRegistry.get(voiceRouteAtom)).toMatchObject({ transcriber: null });
  user.settings(1);
  expect(appAtomRegistry.get(voiceRouteAtom)?.transcriber).toBeTruthy();
  configure({ configured: false, provider: null, model: null, maskedKey: null });
  expect(appAtomRegistry.get(voiceRouteAtom)).toMatchObject({
    transcriber: null,
    reason: expect.anything(),
  });
  configure(openai);
  appAtomRegistry.set(signedInUser, null);
  expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
});

it("does not send a recording to another provider or account", async () => {
  using user = signIn();
  user.settings(1);
  configure(openai);
  const options = { signal: new AbortController().signal };
  const first = await appAtomRegistry.get(voiceRouteAtom)!.transcriber!.prepare(options);
  configure({
    ...openai,
    provider: "openrouter",
    model: "openai/whisper-1",
    revision: "new-revision",
  });
  await expect(first.transcribe("file:///voice.m4a", options)).rejects.toMatchObject({
    code: "cancelled",
  });
  const second = await appAtomRegistry.get(voiceRouteAtom)!.transcriber!.prepare(options);
  appAtomRegistry.set(signedInUser, "user-2");
  await expect(second.transcribe("file:///voice.m4a", options)).rejects.toMatchObject({
    code: "cancelled",
  });
  expect(mocks.fetch).not.toHaveBeenCalled();
});
