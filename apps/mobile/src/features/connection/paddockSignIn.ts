import * as Base64Url from "effect/encoding/Base64Url";
import Constants from "expo-constants";
import * as Crypto from "expo-crypto";
import * as WebBrowser from "expo-web-browser";

import { exchangeAppToken, padcodeApiBaseUrl } from "../../padcodeApi";

const APP_CALLBACK_PATH = "/auth/app/callback";

export type PaddockSignInResult =
  | { readonly _tag: "SignedIn"; readonly appToken: string }
  | { readonly _tag: "Cancelled" }
  | {
      readonly _tag: "Failed";
      readonly reason: "host" | "browser" | "callback" | "exchange";
    };

/** The host the app signs in to: the Padcode API, which serves `/auth/app/callback`. */
export function padcodeApiHost(): string {
  return new URL(padcodeApiBaseUrl()).host;
}

/** Only hosts whose callback the OS gives this app alone: associated domains, verified App Links. */
function signsInTo(apiUrl: URL): boolean {
  if (apiUrl.protocol !== "https:") return false;
  if (process.env.EXPO_OS === "android") {
    return (Constants.expoConfig?.android?.intentFilters ?? []).some(
      (filter) =>
        filter.autoVerify === true &&
        [filter.data ?? []]
          .flat()
          .some(
            (data) =>
              data.scheme === "https" &&
              data.host === apiUrl.host &&
              data.path === APP_CALLBACK_PATH,
          ),
    );
  }
  return (Constants.expoConfig?.ios?.associatedDomains ?? []).includes(
    `webcredentials:${apiUrl.host}`,
  );
}

export async function pkcePair(): Promise<{
  readonly verifier: string;
  readonly challenge: string;
}> {
  const verifier = Base64Url.encode(Crypto.getRandomBytes(32));
  const digest = await Crypto.digest(
    Crypto.CryptoDigestAlgorithm.SHA256,
    new TextEncoder().encode(verifier),
  );
  return { verifier, challenge: Base64Url.encode(new Uint8Array(digest)) };
}

async function authorize(apiUrl: URL): Promise<{
  readonly verifier: string;
  readonly callbackUrl: string;
  readonly redirectUrl: string;
} | null> {
  const { verifier, challenge } = await pkcePair();
  const startUrl = new URL("/auth/paddock/start", apiUrl);
  startUrl.searchParams.set("client", process.env.EXPO_OS === "android" ? "android" : "ios");
  startUrl.searchParams.set("app_challenge", challenge);
  const redirectUrl = new URL(APP_CALLBACK_PATH, apiUrl).toString();
  const session = await WebBrowser.openAuthSessionAsync(startUrl.toString(), redirectUrl, {
    preferUniversalLinks: true,
  });
  return session.type === "success" ? { verifier, callbackUrl: session.url, redirectUrl } : null;
}

export function callbackParams(callbackUrl: string, redirectUrl: string): URLSearchParams | null {
  if (!URL.canParse(callbackUrl)) return null;
  const callback = new URL(callbackUrl);
  const expected = new URL(redirectUrl);
  return callback.origin === expected.origin && callback.pathname === expected.pathname
    ? callback.searchParams
    : null;
}

/**
 * Login with Paddock on the Padcode API: PKCE in the system browser, `/auth/paddock/start` →
 * `/auth/app/callback` with a one-time code, then `POST /auth/app-token` for the app token.
 */
export async function signInWithPaddock(): Promise<PaddockSignInResult> {
  const apiUrl = new URL(padcodeApiBaseUrl());
  if (!signsInTo(apiUrl)) return { _tag: "Failed", reason: "host" };
  let authorized: Awaited<ReturnType<typeof authorize>>;
  try {
    authorized = await authorize(apiUrl);
  } catch {
    return { _tag: "Failed", reason: "browser" };
  }
  if (authorized === null) return { _tag: "Cancelled" };
  const { verifier, callbackUrl, redirectUrl } = authorized;
  const code = callbackParams(callbackUrl, redirectUrl)?.get("code");
  if (!code) return { _tag: "Failed", reason: "callback" };
  try {
    return { _tag: "SignedIn", appToken: await exchangeAppToken(code, verifier) };
  } catch {
    return { _tag: "Failed", reason: "exchange" };
  }
}
