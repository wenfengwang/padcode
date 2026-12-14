import { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { appAtomRegistry } from "../../state/atom-registry";
import {
  chooseVoiceDestination,
  pendingCloudVoiceChoice,
  voiceGrantAtom,
  voiceRouteAtom,
} from "./voiceDestination";
import { readVoiceGrant } from "./voiceGrantStorage";
import { padcodeUserIdAtom } from "../../state/padcodeAuthState";

const mocks = vi.hoisted(() => ({
  read: vi.fn<() => Promise<string | null>>(async () => null),
  write: vi.fn(),
  markerRead: vi.fn<() => string>(),
  markerWrite: vi.fn<(id: string) => void>(),
  probe: vi.fn(),
  fetch: vi.fn<typeof fetch>(),
  transcribe: vi.fn<(pcm: Uint8Array, options: unknown, signal: AbortSignal) => Promise<string>>(),
}));
vi.mock("../../padcodeApi", () => ({ transcribeVoice: mocks.transcribe }));
vi.mock("../../state/padcodeAuthState", () => ({
  padcodeUserIdAtom: Atom.make<string | null>(null).pipe(Atom.keepAlive),
}));
vi.mock("expo", () => ({
  requireOptionalNativeModule: () => ({ decodeRecording: async () => new Uint8Array([0, 0]) }),
}));
vi.mock("expo/fetch", () => ({ fetch: mocks.fetch }));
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
vi.mock("../../connection/runtime", async () => ({
  connectionAtomRuntime: Atom.runtime((await import("effect/http")).FetchHttpClient.layer),
}));
vi.mock("../../state/presentation", () => ({
  environmentPresentations: {
    presentationAtom: Atom.family((id: string) => {
      mocks.probe(id);
      return Atom.make({
        connection: { phase: id === "offline" ? "offline" : "connected" },
        serverConfig: {
          environment: {
            capabilities: { cloudVoiceTranscription: true },
          },
        },
      });
    }),
  },
}));
vi.mock("../../state/session", async () => {
  const Option = await import("effect/Option");
  return {
    environmentSession: {
      preparedConnectionValueAtom: Atom.family((environmentId: string) =>
        Atom.make(
          Option.some({
            environmentId,
            httpBaseUrl: `https://${environmentId}.test`,
            httpAuthorization: { _tag: "Bearer", token: "fixture" },
          }),
        ),
      ),
      sessionStateAtom: Atom.family((_id: string) => Atom.make(true)),
    },
    sessionHasScope: () => true,
  };
});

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
      chooseVoiceDestination(host, "openai");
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
      chooseVoiceDestination(host, "openai");
      failedWrite.mockImplementationOnce(() => {
        throw new Error("storage unavailable");
      });
      expect(() => chooseVoiceDestination(EnvironmentId.make("other-host"), "openai")).toThrow();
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

it("transcribes on the Padcode API for the signed-in user only", async () => {
  const signedInUser = padcodeUserIdAtom as Atom.Writable<string | null>;
  const unmount = appAtomRegistry.mount(voiceRouteAtom);
  try {
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
    appAtomRegistry.set(signedInUser, "user-1");
    const transcriber = appAtomRegistry.get(voiceRouteAtom)?.transcriber;
    expect(transcriber).toBeTruthy();
    mocks.transcribe.mockResolvedValueOnce("hello");
    const options = { signal: new AbortController().signal };
    const recording = await transcriber!.prepare(options);
    await expect(recording.transcribe("file:///voice.m4a", options)).resolves.toBe("hello");
    expect(mocks.transcribe).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      expect.anything(),
      options.signal,
    );
    expect(mocks.fetch).not.toHaveBeenCalled();
    appAtomRegistry.set(signedInUser, null);
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
  } finally {
    unmount();
  }
});

it("a late cloud key save cannot override a newer destination choice", () => {
  const host = EnvironmentId.make("my-server");
  try {
    chooseVoiceDestination(null);
    const first = pendingCloudVoiceChoice(host, "openai");
    chooseVoiceDestination(null);
    first();
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
    expect(JSON.parse(mocks.write.mock.lastCall![1])).toBeNull();

    const older = pendingCloudVoiceChoice(host, "openai");
    const newer = pendingCloudVoiceChoice(host, "xai");
    older();
    expect(appAtomRegistry.get(voiceRouteAtom)).toBeNull();
    newer();
    const grant = appAtomRegistry.get(voiceGrantAtom);
    older();
    expect(appAtomRegistry.get(voiceGrantAtom)).toBe(grant);
    expect(grant?.destination).toEqual({ kind: "cloud", environmentId: host, provider: "xai" });
  } finally {
    appAtomRegistry.reset();
  }
});
