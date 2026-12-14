import * as NodeCrypto from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { browser } = vi.hoisted(() => ({
  browser: { openAuthSessionAsync: vi.fn() },
}));

vi.mock("expo-constants", () => ({ default: { expoConfig: {} } }));
vi.mock("expo-crypto", () => ({
  CryptoDigestAlgorithm: { SHA256: "SHA-256" },
  getRandomBytes: (byteCount: number) => new Uint8Array(NodeCrypto.randomBytes(byteCount)),
  digest: (_algorithm: string, data: Uint8Array) =>
    Promise.resolve(new Uint8Array(NodeCrypto.createHash("sha256").update(data).digest()).buffer),
}));
vi.mock("expo-web-browser", () => browser);

import { connectGitHub } from "./githubConnect";

const STATUS = { enabled: true, connected: true, login: "octocat", needsReconnect: false };
const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", fetchMock);
  vi.stubEnv("EXPO_PUBLIC_PADCODE_API_URL", "https://api.example.test");
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

const bodyOf = (call: number) => JSON.parse(String(fetchMock.mock.calls[call]?.[1]?.body));

it("connects with a challenge bound to the verifier it finishes with", async () => {
  fetchMock
    .mockResolvedValueOnce(Response.json({ url: "https://github.com/login/oauth/authorize?x=1" }))
    .mockResolvedValueOnce(Response.json(STATUS));
  browser.openAuthSessionAsync.mockResolvedValue({
    type: "success",
    url: "https://api.example.test/github/connect/app-callback?code=one-time",
  });

  expect(await connectGitHub()).toEqual({ _tag: "Connected", status: STATUS });

  expect(String(fetchMock.mock.calls[0]?.[0])).toBe("https://api.example.test/github/connect/app");
  expect(browser.openAuthSessionAsync).toHaveBeenCalledWith(
    "https://github.com/login/oauth/authorize?x=1",
    "https://api.example.test/github/connect/app-callback",
    { preferUniversalLinks: true },
  );
  expect(String(fetchMock.mock.calls[1]?.[0])).toBe(
    "https://api.example.test/github/connect/finish",
  );
  const { appChallenge } = bodyOf(0);
  const { code, codeVerifier } = bodyOf(1);
  expect(code).toBe("one-time");
  expect(NodeCrypto.createHash("sha256").update(codeVerifier).digest("base64url")).toBe(
    appChallenge,
  );
});

it("reports a closed browser or a cancelled GitHub prompt as cancelled", async () => {
  fetchMock.mockImplementation(() =>
    Promise.resolve(Response.json({ url: "https://github.com/login/oauth/authorize" })),
  );
  browser.openAuthSessionAsync.mockResolvedValueOnce({ type: "cancel" });
  expect(await connectGitHub()).toEqual({ _tag: "Cancelled" });

  browser.openAuthSessionAsync.mockResolvedValueOnce({
    type: "success",
    url: "https://api.example.test/github/connect/app-callback?error=cancelled",
  });
  expect(await connectGitHub()).toEqual({ _tag: "Cancelled" });
  expect(fetchMock).toHaveBeenCalledTimes(2);
});

it("fails on a callback from another host", async () => {
  fetchMock.mockResolvedValue(Response.json({ url: "https://github.com/login/oauth/authorize" }));
  browser.openAuthSessionAsync.mockResolvedValue({
    type: "success",
    url: "https://evil.example.test/github/connect/app-callback?code=one-time",
  });
  expect(await connectGitHub()).toEqual({ _tag: "Failed" });
  expect(fetchMock).toHaveBeenCalledTimes(1);
});
