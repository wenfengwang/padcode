import * as WebBrowser from "expo-web-browser";

import {
  finishGitHubAppConnect,
  type GitHubStatus,
  padcodeApiUrl,
  startGitHubAppConnect,
} from "../../padcodeApi";
import { callbackParams, pkcePair } from "./paddockSignIn";

export type GitHubConnectResult =
  | { readonly _tag: "Connected"; readonly status: GitHubStatus }
  | { readonly _tag: "Cancelled" }
  | { readonly _tag: "Failed" };

/**
 * Connects the user's GitHub account on the Padcode API: PKCE in the system browser,
 * `POST /github/connect/app` → GitHub → `/github/connect/app-callback` with a one-time code,
 * then `POST /github/connect/finish`. API errors reject.
 */
export async function connectGitHub(): Promise<GitHubConnectResult> {
  const { verifier, challenge } = await pkcePair();
  const authorizeUrl = await startGitHubAppConnect(challenge);
  const redirectUrl = padcodeApiUrl("/github/connect/app-callback");
  const session = await WebBrowser.openAuthSessionAsync(authorizeUrl, redirectUrl, {
    preferUniversalLinks: true,
  });
  if (session.type !== "success") return { _tag: "Cancelled" };
  const params = callbackParams(session.url, redirectUrl);
  if (params?.get("error") === "cancelled") return { _tag: "Cancelled" };
  const code = params?.get("code");
  if (!code) return { _tag: "Failed" };
  return { _tag: "Connected", status: await finishGitHubAppConnect(code, verifier) };
}
