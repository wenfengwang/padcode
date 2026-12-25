import * as SecureStore from "expo-secure-store";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { store, signIn, clearKept } = vi.hoisted(() => ({
  store: new Map<string, string>(),
  signIn: vi.fn(),
  clearKept: vi.fn(async () => {}),
}));

vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 0,
  getItemAsync: vi.fn((key: string) => Promise.resolve(store.get(key) ?? null)),
  setItemAsync: (key: string, value: string) => {
    store.set(key, value);
    return Promise.resolve();
  },
  deleteItemAsync: (key: string) => {
    store.delete(key);
    return Promise.resolve();
  },
}));
vi.mock("../features/connection/paddockSignIn", () => ({ signInWithPaddock: signIn }));
vi.mock("../lib/attachmentDownload", () => ({ clearKeptAttachmentFiles: clearKept }));
vi.mock("../features/agent-awareness/pushRegistration", () => ({
  releasePushDevice: () => Promise.resolve(),
}));
vi.mock("./atom-registry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return { appAtomRegistry: AtomRegistry.make() };
});

import { padcodeBearerToken } from "../padcodeApi";
import { appAtomRegistry } from "./atom-registry";
import { installPadcodeSession, signInToPadcode, signOutOfPadcode } from "./padcodeAuth";
import { padcodeAuthAtom, padcodeUserIdAtom } from "./padcodeAuthState";

const ME = {
  userId: "usr_1",
  email: "dev@example.test",
  projectId: "prj_1",
  paddockBaseUrl: "https://paddock.example.test/v1",
};

const fetchMock = vi.fn<typeof fetch>();
const auth = () => appAtomRegistry.get(padcodeAuthAtom);
const flush = async () => {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
};
let uninstall: (() => void) | null = null;

beforeEach(() => {
  store.clear();
  fetchMock.mockReset();
  signIn.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("EXPO_PUBLIC_PADCODE_API_URL", "https://api.example.test");
});

afterEach(() => {
  uninstall?.();
  uninstall = null;
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("padcode session", () => {
  it("starts signed out without a stored token", async () => {
    const session = installPadcodeSession();
    uninstall = session.dispose;
    await session.restored;
    expect(auth()).toEqual({ status: "signedOut" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("finishes local restoration signed out if the keychain read fails", async () => {
    vi.mocked(SecureStore.getItemAsync).mockRejectedValueOnce(new Error("keychain unavailable"));
    const session = installPadcodeSession();
    uninstall = session.dispose;
    await session.restored;
    expect(auth()).toEqual({ status: "signedOut" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does not authorize a cached identity while a different token is being confirmed", async () => {
    store.set("padcode.app-token", "token");
    store.set("padcode.me", JSON.stringify(ME));
    const network = Promise.withResolvers<Response>();
    fetchMock.mockReturnValueOnce(network.promise);
    const session = installPadcodeSession();
    uninstall = session.dispose;
    await session.restored;
    expect(appAtomRegistry.get(padcodeUserIdAtom)).toBeNull();
    network.resolve(Response.json({ ...ME, userId: "another" }));
    await flush();
    expect(appAtomRegistry.get(padcodeUserIdAtom)).toBe("another");
  });

  it("confirms the stored token with /me", async () => {
    store.set("padcode.app-token", "app-token");
    store.set("padcode.me", JSON.stringify(ME));
    fetchMock.mockResolvedValue(Response.json({ ...ME, email: "new@example.test" }));
    uninstall = installPadcodeSession().dispose;
    await flush();
    await flush();

    expect(padcodeBearerToken()).toBe("app-token");
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(String(url)).toBe("https://api.example.test/me");
    expect(init?.headers).toEqual({ authorization: "Bearer app-token" });
    expect(auth()).toEqual({ status: "signedIn", me: { ...ME, email: "new@example.test" } });
  });

  it("stays unconfirmed while offline, retries and signs out on rejection", async () => {
    vi.useFakeTimers();
    try {
      store.set("padcode.app-token", "stale");
      store.set("padcode.me", JSON.stringify(ME));
      fetchMock
        .mockRejectedValueOnce(new Error("offline"))
        .mockResolvedValueOnce(Response.json({}, { status: 401 }));
      const session = installPadcodeSession();
      uninstall = session.dispose;
      await session.restored;
      await vi.advanceTimersByTimeAsync(0);
      expect(auth().status).toBe("loading");
      expect(appAtomRegistry.get(padcodeUserIdAtom)).toBeNull();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(auth().status).toBe("signedOut");
      expect(padcodeBearerToken()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("signs out when the API refuses the stored token", async () => {
    store.set("padcode.app-token", "revoked");
    fetchMock.mockResolvedValue(
      Response.json({ error: { code: "unauthorized" } }, { status: 401 }),
    );
    uninstall = installPadcodeSession().dispose;
    await flush();
    await flush();
    await flush();

    expect(auth()).toEqual({ status: "signedOut" });
    expect(store.has("padcode.app-token")).toBe(false);
    expect(padcodeBearerToken()).toBeNull();
  });

  it("stores the app token from sign-in and loads the user", async () => {
    uninstall = installPadcodeSession().dispose;
    signIn.mockResolvedValue({ _tag: "SignedIn", appToken: "fresh-token" });
    fetchMock.mockResolvedValue(Response.json(ME));

    expect(await signInToPadcode()).toEqual({ _tag: "SignedIn", appToken: "fresh-token" });
    await flush();
    expect(store.get("padcode.app-token")).toBe("fresh-token");
    expect(auth()).toEqual({ status: "signedIn", me: ME });
    expect(store.has("padcode.me")).toBe(false);
  });

  it("retires the old account before making requests with a replacement token", async () => {
    store.set("padcode.app-token", "app-token");
    fetchMock.mockResolvedValueOnce(Response.json(ME));
    uninstall = installPadcodeSession().dispose;
    await flush();
    expect(appAtomRegistry.get(padcodeUserIdAtom)).toBe(ME.userId);

    const confirming = Promise.withResolvers<void>();
    const response = Promise.withResolvers<Response>();
    fetchMock.mockImplementationOnce(() => {
      confirming.resolve();
      return response.promise;
    });
    signIn.mockResolvedValueOnce({ _tag: "SignedIn", appToken: "next-token" });
    const change = signInToPadcode();
    await confirming.promise;
    const previousIdentity = appAtomRegistry.get(padcodeUserIdAtom);
    response.resolve(Response.json({ ...ME, userId: "another" }));
    await change;
    expect(previousIdentity).toBeNull();
    expect(appAtomRegistry.get(padcodeUserIdAtom)).toBe("another");
  });

  it("does not keep a sign-in whose /me fails", async () => {
    uninstall = installPadcodeSession().dispose;
    await flush();
    signIn.mockResolvedValue({ _tag: "SignedIn", appToken: "fresh-token" });
    fetchMock.mockRejectedValue(new TypeError("Network request failed"));

    expect(await signInToPadcode()).toEqual({ _tag: "Failed", reason: "exchange" });
    expect(auth()).toEqual({ status: "signedOut" });
    expect(store.size).toBe(0);
    expect(padcodeBearerToken()).toBeNull();
  });

  it("leaves a cancelled sign-in signed out", async () => {
    uninstall = installPadcodeSession().dispose;
    await flush();
    signIn.mockResolvedValue({ _tag: "Cancelled" });
    expect(await signInToPadcode()).toEqual({ _tag: "Cancelled" });
    expect(auth()).toEqual({ status: "signedOut" });
    expect(store.size).toBe(0);
  });

  it("signs out on the API and forgets the token", async () => {
    store.set("padcode.app-token", "app-token");
    fetchMock.mockResolvedValue(Response.json(ME));
    uninstall = installPadcodeSession().dispose;
    await flush();
    fetchMock.mockResolvedValue(new Response(null, { status: 204 }));
    clearKept.mockClear();

    await signOutOfPadcode();
    expect(clearKept).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls.at(-1)!;
    expect(String(url)).toBe("https://api.example.test/auth/logout");
    expect(init?.method).toBe("POST");
    expect(auth()).toEqual({ status: "signedOut" });
    expect(store.size).toBe(0);
  });
});
