import { PaddockClient } from "@paddockai/client";
import { fetch as expoFetch } from "expo/fetch";

import { fetchPaddockToken, type Me, toPadcodeApiError } from "../padcodeApi";
import { refreshAgents } from "./agents";

const fetchToken: typeof fetchPaddockToken = (scope) =>
  fetchPaddockToken(scope).catch((cause: unknown) => {
    if ("agentIds" in scope && toPadcodeApiError(cause).status === 404) refreshAgents();
    throw cause;
  });

let current: { readonly me: Me; readonly paddock: PaddockClient } | null = null;

/**
 * The signed-in user's Paddock client. Watches stream through `expo/fetch` (React Native's own
 * fetch has no response body stream); client tokens come from the Padcode API.
 */
export function paddockClientFor(me: Me): PaddockClient {
  if (current?.me.userId !== me.userId || current.me.paddockBaseUrl !== me.paddockBaseUrl) {
    current = {
      me,
      paddock: new PaddockClient({
        baseUrl: me.paddockBaseUrl,
        token: fetchToken,
        fetch: expoFetch as unknown as typeof fetch,
      }),
    };
  }
  return current.paddock;
}

/** Drops the signed-out user's client. */
export function forgetPaddockClient(): void {
  current = null;
}

/** The signed-in shell's client, for calls made outside React. */
export function readPaddockClient(): PaddockClient {
  if (current === null) throw new Error("The Paddock client is not ready before sign-in.");
  return current.paddock;
}

export function commitIdentity(): { readonly name: string; readonly email: string } | undefined {
  if (current === null) return undefined;
  const { email } = current.me;
  return { name: email.slice(0, Math.max(email.indexOf("@"), 0)) || email, email };
}
