import * as NodeCrypto from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { browser } = vi.hoisted(() => ({
  browser: { openAuthSessionAsync: vi.fn() },
}));

vi.mock("expo-constants", () => {
  const appLink = (host: string) => ({
    scheme: "https",
    host,
    path: "/auth/app/callback",
  });
  return {
    default: {
      expoConfig: {
        scheme: "padcode",
        ios: {
          associatedDomains: [
            "webcredentials:api.ade.paddockai.dev",
            "webcredentials:api.code.paddockai.dev",
          ],
        },
        android: {
          intentFilters: [
            { action: "VIEW", autoVerify: true, data: [appLink("api.ade.paddockai.dev")] },
            { action: "VIEW", data: [appLink("api.code.paddockai.dev")] },
          ],
        },
      },
    },
  };
});
vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  getRandomBytes: (byteCount: number) => new Uint8Array(NodeCrypto.randomBytes(byteCount)),
  digest: (_algorithm: string, data: Uint8Array) =>
    Promise.resolve(new Uint8Array(NodeCrypto.createHash("sha256").update(data).digest()).buffer),
}));
vi.mock("expo-web-browser", () => browser);

import { signInWithPaddock } from "./paddockSignIn";

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("EXPO_OS", "ios");
  vi.stubEnv("EXPO_PUBLIC_PADCODE_API_URL", "https://api.ade.paddockai.dev/");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it.each(["ios", "android"])("signs in on %s with a challenge bound to the code", async (os) => {
  vi.stubEnv("EXPO_OS", os);
  let challenge = "";
  browser.openAuthSessionAsync.mockImplementation(
    async (url: string, redirectUrl: string, options: unknown) => {
      const start = new URL(url);
      expect(`${start.origin}${start.pathname}`).toBe(
        "https://api.ade.paddockai.dev/auth/paddock/start",
      );
      expect([...start.searchParams.keys()]).toEqual(["client", "app_challenge"]);
      expect(start.searchParams.get("client")).toBe(os);
      expect(redirectUrl).toBe("https://api.ade.paddockai.dev/auth/app/callback");
      expect(options).toEqual({ preferUniversalLinks: true });
      challenge = start.searchParams.get("app_challenge")!;
      return {
        type: "success",
        url: "https://api.ade.paddockai.dev/auth/app/callback?code=one-time-code",
      };
    },
  );
  fetchMock.mockResolvedValue(Response.json({ access_token: "app-token" }));

  expect(await signInWithPaddock()).toEqual({ _tag: "SignedIn", appToken: "app-token" });
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(String(url)).toBe("https://api.ade.paddockai.dev/auth/app-token");
  expect(init?.method).toBe("POST");
  const body = JSON.parse(String(init?.body)) as { code: string; code_verifier: string };
  expect(body.code).toBe("one-time-code");
  expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(NodeCrypto.createHash("sha256").update(body.code_verifier).digest("base64url")).toBe(
    challenge,
  );
});

it("reports a dismissed sign-in as cancelled without calling the API", async () => {
  browser.openAuthSessionAsync.mockResolvedValue({ type: "cancel" });

  expect(await signInWithPaddock()).toEqual({ _tag: "Cancelled" });
  expect(fetchMock).not.toHaveBeenCalled();
});

it("fails without calling the API when the sign-in sheet cannot open", async () => {
  browser.openAuthSessionAsync.mockRejectedValue(new Error("Another session is in progress."));

  expect(await signInWithPaddock()).toEqual({ _tag: "Failed", reason: "browser" });
  expect(fetchMock).not.toHaveBeenCalled();
});

it("refuses a callback without a code or at another address", async () => {
  const callbacks = [
    "https://api.ade.paddockai.dev/auth/app/callback",
    "https://evil.example/auth/app/callback?code=x",
    "https://api.ade.paddockai.dev/auth/app/callback/x?code=x",
    "padcode://auth/callback?code=x",
  ];
  for (const url of callbacks)
    browser.openAuthSessionAsync.mockResolvedValueOnce({ type: "success", url });

  for (let attempt = 0; attempt < callbacks.length; attempt++) {
    expect(await signInWithPaddock()).toEqual({ _tag: "Failed", reason: "callback" });
  }
  expect(fetchMock).not.toHaveBeenCalled();
});

it("fails when the API refuses the code", async () => {
  browser.openAuthSessionAsync.mockResolvedValue({
    type: "success",
    url: "https://api.ade.paddockai.dev/auth/app/callback?code=spent",
  });
  fetchMock.mockResolvedValue(
    Response.json(
      { error: { code: "invalid_grant", message: "The code is invalid or expired" } },
      { status: 400 },
    ),
  );

  expect(await signInWithPaddock()).toEqual({ _tag: "Failed", reason: "exchange" });
});

it("does not start a sign-in to an API host outside the app's associated domains", async () => {
  for (const apiUrl of [
    "https://api.example.com",
    "http://api.ade.paddockai.dev",
    "https://api.ade.paddockai.dev:8443",
  ]) {
    vi.stubEnv("EXPO_PUBLIC_PADCODE_API_URL", apiUrl);
    expect(await signInWithPaddock()).toEqual({ _tag: "Failed", reason: "host" });
  }
  // Android needs a verified App Link: neither an iOS associated domain nor an unverified filter.
  vi.stubEnv("EXPO_OS", "android");
  vi.stubEnv("EXPO_PUBLIC_PADCODE_API_URL", "https://api.code.paddockai.dev");
  expect(await signInWithPaddock()).toEqual({ _tag: "Failed", reason: "host" });
  expect(browser.openAuthSessionAsync).not.toHaveBeenCalled();
});
