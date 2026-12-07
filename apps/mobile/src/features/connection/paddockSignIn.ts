import { resolveRemoteHttpBaseUrl } from "@t3tools/shared/remote";
import * as Base64Url from "effect/encoding/Base64Url";
import Constants from "expo-constants";
import * as Crypto from "expo-crypto";
import * as WebBrowser from "expo-web-browser";

export type PaddockSignInResult =
  | {
      readonly _tag: "SignedIn";
      readonly httpBaseUrl: string;
      readonly bearerToken: string;
    }
  | { readonly _tag: "Cancelled" }
  | {
      readonly _tag: "Failed";
      readonly reason: "address" | "host" | "browser" | "callback" | "exchange";
    };

export const PADDOCK_SERVER_ADDRESS =
  process.env.EXPO_PUBLIC_PADCODE_SERVER_URL?.trim() || "code.paddockai.dev";

function signsInTo(httpBaseUrl: string): boolean {
  const url = new URL(httpBaseUrl);
  return (
    url.protocol === "https:" &&
    (Constants.expoConfig?.ios?.associatedDomains ?? []).includes(`webcredentials:${url.host}`)
  );
}

async function pkcePair(): Promise<{ readonly verifier: string; readonly challenge: string }> {
  const verifier = Base64Url.encode(Crypto.getRandomBytes(32));
  const digest = await Crypto.digest(
    Crypto.CryptoDigestAlgorithm.SHA256,
    new TextEncoder().encode(verifier),
  );
  return { verifier, challenge: Base64Url.encode(new Uint8Array(digest)) };
}

async function authorize(httpBaseUrl: string): Promise<{
  readonly verifier: string;
  readonly callbackUrl: string;
  readonly redirectUrl: string;
} | null> {
  const { verifier, challenge } = await pkcePair();
  const startUrl = new URL("/auth/paddock/start", httpBaseUrl);
  startUrl.searchParams.set("client", "ios");
  startUrl.searchParams.set("app_challenge", challenge);
  const redirectUrl = new URL("/auth/app/callback", httpBaseUrl).toString();
  const session = await WebBrowser.openAuthSessionAsync(startUrl.toString(), redirectUrl, {
    preferUniversalLinks: true,
  });
  return session.type === "success" ? { verifier, callbackUrl: session.url, redirectUrl } : null;
}

function callbackCode(callbackUrl: string, redirectUrl: string): string | null {
  if (!URL.canParse(callbackUrl)) return null;
  const callback = new URL(callbackUrl);
  const expected = new URL(redirectUrl);
  return callback.origin === expected.origin && callback.pathname === expected.pathname
    ? callback.searchParams.get("code")
    : null;
}

export async function signInWithPaddock(address: string): Promise<PaddockSignInResult> {
  let httpBaseUrl: string;
  try {
    httpBaseUrl = resolveRemoteHttpBaseUrl(address);
  } catch {
    return { _tag: "Failed", reason: "address" };
  }
  if (!signsInTo(httpBaseUrl)) return { _tag: "Failed", reason: "host" };
  let authorized: Awaited<ReturnType<typeof authorize>>;
  try {
    authorized = await authorize(httpBaseUrl);
  } catch {
    return { _tag: "Failed", reason: "browser" };
  }
  if (authorized === null) return { _tag: "Cancelled" };
  const { verifier, callbackUrl, redirectUrl } = authorized;
  const code = callbackCode(callbackUrl, redirectUrl);
  if (!code) return { _tag: "Failed", reason: "callback" };

  try {
    const response = await fetch(new URL("/api/auth/app-token", httpBaseUrl), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, code_verifier: verifier }),
    });
    const body = response.ok ? ((await response.json()) as { access_token?: unknown }) : null;
    if (typeof body?.access_token !== "string" || body.access_token === "") {
      return { _tag: "Failed", reason: "exchange" };
    }
    return { _tag: "SignedIn", httpBaseUrl, bearerToken: body.access_token };
  } catch {
    return { _tag: "Failed", reason: "exchange" };
  }
}
