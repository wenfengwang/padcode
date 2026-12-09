import { PaddockClient } from "@paddockai/client";

import { fetchPaddockToken } from "../padcodeApi";

let current: { readonly baseUrl: string; readonly paddock: PaddockClient } | null = null;

export function paddockClientFor(baseUrl: string): PaddockClient {
  if (current?.baseUrl !== baseUrl) {
    current = { baseUrl, paddock: new PaddockClient({ baseUrl, token: fetchPaddockToken }) };
  }
  return current.paddock;
}

/** The signed-in shell's client, for calls made outside React. */
export function readPaddockClient(): PaddockClient {
  if (current === null) throw new Error("The Paddock client is not ready before sign-in.");
  return current.paddock;
}
