import { PaddockClient } from "@paddockai/client";

import type { fetchPaddockToken, Me } from "../padcodeApi";

let current: { readonly me: Me; readonly paddock: PaddockClient } | null = null;
let waiting: Array<(client: PaddockClient) => void> = [];

export function paddockClientFor(me: Me, token: typeof fetchPaddockToken): PaddockClient {
  if (
    current?.me.userId !== me.userId ||
    current.me.projectId !== me.projectId ||
    current.me.paddockBaseUrl !== me.paddockBaseUrl
  ) {
    current = {
      me,
      paddock: new PaddockClient({
        baseUrl: me.paddockBaseUrl,
        token,
      }),
    };
  }
  for (const resolve of waiting) resolve(current.paddock);
  waiting = [];
  return current.paddock;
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
