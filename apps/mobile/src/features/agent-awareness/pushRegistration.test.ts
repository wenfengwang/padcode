import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

const { store, notifications, platform } = vi.hoisted(() => ({
  store: new Map<string, string>(),
  notifications: {
    granted: true,
    token: { type: "ios", data: "ab".repeat(32) } as { type: string; data: unknown },
    tokenListener: null as ((token: { type: string; data: unknown }) => void) | null,
  },
  platform: { OS: "ios" as "ios" | "android" },
}));

vi.mock("expo-secure-store", () => ({
  AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: 0,
  getItemAsync: (key: string) => Promise.resolve(store.get(key) ?? null),
  setItemAsync: (key: string, value: string) => {
    store.set(key, value);
    return Promise.resolve();
  },
  deleteItemAsync: (key: string) => {
    store.delete(key);
    return Promise.resolve();
  },
}));
vi.mock("expo-notifications", () => ({
  getPermissionsAsync: () => Promise.resolve({ granted: notifications.granted }),
  getDevicePushTokenAsync: () => Promise.resolve(notifications.token),
  addPushTokenListener: (listener: (token: { type: string; data: unknown }) => void) => {
    notifications.tokenListener = listener;
    return { remove: () => (notifications.tokenListener = null) };
  },
}));
vi.mock("expo-constants", () => ({
  default: {
    deviceName: "Test phone",
    expoConfig: {
      version: "0.2.0",
      ios: { bundleIdentifier: "dev.paddockai.padcode" },
      android: { package: "dev.paddockai.padcode" },
      extra: { appVariant: "production" },
    },
  },
}));
vi.mock("react-native", () => ({
  Platform: {
    get OS() {
      return platform.OS;
    },
  },
  AppState: { addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock("./capabilities", () => ({ supportsAgentAwarenessPush: () => true }));
vi.mock("../../state/atom-registry", async () => {
  const { AtomRegistry } = await import("effect/reactivity");
  return { appAtomRegistry: AtomRegistry.make() };
});

import { setPadcodeBearerToken } from "../../padcodeApi";
import { appAtomRegistry } from "../../state/atom-registry";
import { padcodeAuthAtom } from "../../state/padcodeAuthState";
import {
  getPushRegistrationStatus,
  installPushRegistration,
  pushDeviceRegistration,
  releasePushDevice,
} from "./pushRegistration";

const ME = {
  userId: "usr_1",
  email: "dev@example.test",
  projectId: "prj_1",
  paddockBaseUrl: "https://paddock.example.test/v1",
};

const DEVICE = {
  id: "pdv_1",
  platform: "ios",
  appId: "dev.paddockai.padcode",
  environment: "production",
  deviceName: "Test phone",
  appVersion: "0.2.0",
  createdAt: "2026-12-09T00:00:00.000000Z",
  updatedAt: "2026-12-09T00:00:00.000000Z",
};

const fetchMock = vi.fn<typeof fetch>();
const flush = async () => {
  for (let turn = 0; turn < 30; turn++) await Promise.resolve();
};
const requests = () =>
  fetchMock.mock.calls.map(([url, init]) => ({
    url: String(url),
    method: init?.method ?? "GET",
    body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
  }));
let uninstall: (() => void) | null = null;

beforeEach(() => {
  store.clear();
  notifications.granted = true;
  notifications.token = { type: "ios", data: "ab".repeat(32) };
  platform.OS = "ios";
  fetchMock.mockReset();
  fetchMock.mockImplementation(() => Promise.resolve(Response.json(DEVICE)));
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("EXPO_PUBLIC_PADCODE_API_URL", "https://api.example.test");
  setPadcodeBearerToken("app-token");
  appAtomRegistry.set(padcodeAuthAtom, { status: "signedOut" });
});

afterEach(() => {
  uninstall?.();
  uninstall = null;
  setPadcodeBearerToken(null);
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("push registration", () => {
  it("describes iOS and Android devices as POST /push/devices expects", () => {
    expect(pushDeviceRegistration("ab".repeat(32))).toEqual({
      platform: "ios",
      token: "ab".repeat(32),
      appId: "dev.paddockai.padcode",
      environment: "production",
      deviceName: "Test phone",
      appVersion: "0.2.0",
    });
    platform.OS = "android";
    expect(pushDeviceRegistration("fcm:token")).toEqual({
      platform: "android",
      token: "fcm:token",
      appId: "dev.paddockai.padcode",
      deviceName: "Test phone",
      appVersion: "0.2.0",
    });
  });

  it("registers the device when a user signs in and again when the token rotates", async () => {
    uninstall = installPushRegistration();
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();

    appAtomRegistry.set(padcodeAuthAtom, { status: "signedIn", me: ME });
    await flush();
    expect(requests()).toEqual([
      {
        url: "https://api.example.test/push/devices",
        method: "POST",
        body: expect.objectContaining({ platform: "ios", token: "ab".repeat(32) }),
      },
    ]);
    expect(getPushRegistrationStatus()).toBe("registered");
    expect(store.get("padcode.push-device")).toBe("pdv_1");

    notifications.tokenListener?.({ type: "ios", data: "cd".repeat(32) });
    await flush();
    expect(requests()[1]?.body).toEqual(expect.objectContaining({ token: "cd".repeat(32) }));
  });

  it("does not register without notification permission", async () => {
    notifications.granted = false;
    appAtomRegistry.set(padcodeAuthAtom, { status: "signedIn", me: ME });
    uninstall = installPushRegistration();
    await flush();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getPushRegistrationStatus()).toBe("unknown");
  });

  it("reports a refused registration as failed", async () => {
    fetchMock.mockImplementation(() =>
      Promise.resolve(Response.json({ error: { code: "unsupported_app" } }, { status: 400 })),
    );
    appAtomRegistry.set(padcodeAuthAtom, { status: "signedIn", me: ME });
    uninstall = installPushRegistration();
    await flush();
    expect(getPushRegistrationStatus()).toBe("failed");
  });

  it("deletes the registered device on release", async () => {
    appAtomRegistry.set(padcodeAuthAtom, { status: "signedIn", me: ME });
    uninstall = installPushRegistration();
    await flush();
    fetchMock.mockImplementation(() => Promise.resolve(new Response(null, { status: 204 })));

    await releasePushDevice();
    expect(requests().at(-1)).toEqual({
      url: "https://api.example.test/push/devices/pdv_1",
      method: "DELETE",
      body: undefined,
    });
    expect(store.has("padcode.push-device")).toBe(false);
    expect(getPushRegistrationStatus()).toBe("unknown");
  });
});
