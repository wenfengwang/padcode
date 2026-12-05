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
      readonly reason: "address" | "browser" | "callback" | "exchange";
    };

function appScheme(): string {
  const scheme = Constants.expoConfig?.scheme;
  const first = Array.isArray(scheme) ? scheme[0] : scheme;
  if (!first) throw new Error("The app config has no URL scheme.");
  return first;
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
  const scheme = appScheme();
  const { verifier, challenge } = await pkcePair();
  const startUrl = new URL("/auth/paddock/start", httpBaseUrl);
  startUrl.searchParams.set("client", "ios");
  startUrl.searchParams.set("app_challenge", challenge);
  startUrl.searchParams.set("app_scheme", scheme);
  const redirectUrl = `${scheme}://auth/callback`;
  const session = await WebBrowser.openAuthSessionAsync(startUrl.toString(), redirectUrl);
  return session.type === "success" ? { verifier, callbackUrl: session.url, redirectUrl } : null;
}

export async function signInWithPaddock(address: string): Promise<PaddockSignInResult> {
  let httpBaseUrl: string;
  try {
    httpBaseUrl = resolveRemoteHttpBaseUrl(address);
  } catch {
    return { _tag: "Failed", reason: "address" };
  }
  let authorized: Awaited<ReturnType<typeof authorize>>;
  try {
    authorized = await authorize(httpBaseUrl);
  } catch {
    return { _tag: "Failed", reason: "browser" };
  }
  if (authorized === null) return { _tag: "Cancelled" };
  const { verifier, callbackUrl, redirectUrl } = authorized;
  const code = callbackUrl.startsWith(redirectUrl)
    ? new URL(callbackUrl).searchParams.get("code")
    : null;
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
