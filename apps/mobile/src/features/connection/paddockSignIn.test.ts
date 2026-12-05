import * as NodeCrypto from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const { browser } = vi.hoisted(() => ({
  browser: { openAuthSessionAsync: vi.fn() },
}));

vi.mock("expo-constants", () => ({ default: { expoConfig: { scheme: "padcode-preview" } } }));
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
});

afterEach(() => {
  vi.unstubAllGlobals();
});

it("signs in through the server with a challenge bound to the code it exchanges", async () => {
  let challenge = "";
  browser.openAuthSessionAsync.mockImplementation(async (url: string, redirectUrl: string) => {
    const start = new URL(url);
    expect(`${start.origin}${start.pathname}`).toBe("https://ade.paddockai.dev/auth/paddock/start");
    expect(start.searchParams.get("client")).toBe("ios");
    expect(start.searchParams.get("app_scheme")).toBe("padcode-preview");
    expect(redirectUrl).toBe("padcode-preview://auth/callback");
    challenge = start.searchParams.get("app_challenge")!;
    return { type: "success", url: "padcode-preview://auth/callback?code=one-time-code" };
  });
  fetchMock.mockResolvedValue(Response.json({ access_token: "session-token" }));

  const result = await signInWithPaddock(" ade.paddockai.dev ");

  expect(result).toEqual({
    _tag: "SignedIn",
    httpBaseUrl: "https://ade.paddockai.dev/",
    bearerToken: "session-token",
  });
  const [url, init] = fetchMock.mock.calls[0]!;
  expect(String(url)).toBe("https://ade.paddockai.dev/api/auth/app-token");
  const body = JSON.parse(String(init?.body)) as { code: string; code_verifier: string };
  expect(body.code).toBe("one-time-code");
  expect(challenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
  expect(NodeCrypto.createHash("sha256").update(body.code_verifier).digest("base64url")).toBe(
    challenge,
  );
});

it("reports a dismissed sign-in as cancelled without calling the server", async () => {
  browser.openAuthSessionAsync.mockResolvedValue({ type: "cancel" });

  expect(await signInWithPaddock("ade.paddockai.dev")).toEqual({ _tag: "Cancelled" });
  expect(fetchMock).not.toHaveBeenCalled();
});

it("fails without calling the server when the sign-in sheet cannot open", async () => {
  browser.openAuthSessionAsync.mockRejectedValue(new Error("Another session is in progress."));

  expect(await signInWithPaddock("ade.paddockai.dev")).toEqual({
    _tag: "Failed",
    reason: "browser",
  });
  expect(fetchMock).not.toHaveBeenCalled();
});

it("refuses a callback without a code or on another scheme", async () => {
  browser.openAuthSessionAsync
    .mockResolvedValueOnce({ type: "success", url: "padcode-preview://auth/callback" })
    .mockResolvedValueOnce({ type: "success", url: "padcode://auth/callback?code=x" });

  for (let attempt = 0; attempt < 2; attempt++) {
    expect(await signInWithPaddock("ade.paddockai.dev")).toEqual({
      _tag: "Failed",
      reason: "callback",
    });
  }
  expect(fetchMock).not.toHaveBeenCalled();
});

it("fails when the server refuses the code or the address is empty", async () => {
  browser.openAuthSessionAsync.mockResolvedValue({
    type: "success",
    url: "padcode-preview://auth/callback?code=spent",
  });
  fetchMock.mockResolvedValue(
    Response.json({ error: "invalid_grant", message: "expired" }, { status: 400 }),
  );

  expect(await signInWithPaddock("ade.paddockai.dev")).toEqual({
    _tag: "Failed",
    reason: "exchange",
  });
  expect(await signInWithPaddock("   ")).toEqual({ _tag: "Failed", reason: "address" });
});
