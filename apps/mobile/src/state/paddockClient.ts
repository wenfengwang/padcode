import type { PaddockClient, TokenScope } from "@paddockai/client";
import { createAgentClient } from "@t3tools/client-runtime/agents/client";
import type { AgentScope } from "@t3tools/client-runtime/agents/directory";
import { fetch as expoFetch } from "expo/fetch";

import type { fetchPaddockToken, Me } from "../padcodeApi";

let current: { readonly me: Me; readonly paddock: PaddockClient } | null = null;
let waiting: Array<(client: PaddockClient) => void> = [];

/**
 * The signed-in user's Paddock client. Watches stream through `expo/fetch` (React Native's own
 * fetch has no response body stream); client tokens come from the Padcode API.
 */
export function paddockClientFor(
  me: Me,
  token: typeof fetchPaddockToken,
  scopeFor: (target: TokenScope) => AgentScope | null,
): PaddockClient {
  if (
    current?.me.userId !== me.userId ||
    current.me.projectId !== me.projectId ||
    current.me.paddockBaseUrl !== me.paddockBaseUrl
  ) {
    const paddock: PaddockClient = createAgentClient({
      userId: me.userId,
      baseUrl: me.paddockBaseUrl,
      token,
      scopeFor: (target) => (current?.paddock === paddock ? scopeFor(target) : null),
      fetch: expoFetch as unknown as typeof fetch,
    });
    current = { me, paddock };
  }
  for (const resolve of waiting) resolve(current.paddock);
  waiting = [];
  return current.paddock;
}

/** Drops the signed-out user's client. */
export function forgetPaddockClient(): void {
  current = null;
}

/** The signed-in user's client, once the signed-in shell has made it. */
export function whenPaddockClient(): Promise<PaddockClient> {
  if (current !== null) return Promise.resolve(current.paddock);
  return new Promise((resolve) => {
    waiting.push(resolve);
  });
}

/** The signed-in shell's client, for calls made outside React. */
export function readPaddockClient(): PaddockClient {
  if (current === null) throw new Error("The Paddock client is not ready before sign-in.");
  return current.paddock;
}

export function readPaddockAccount(): Me | null {
  return current?.me ?? null;
}

export function commitIdentity(): { readonly name: string; readonly email: string } | undefined {
  if (current === null) return undefined;
  const { email } = current.me;
  return { name: email.slice(0, Math.max(email.indexOf("@"), 0)) || email, email };
}
