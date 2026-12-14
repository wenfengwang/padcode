import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";

import type { Me } from "../padcodeApi";

export type PadcodeAuthState =
  | { readonly status: "loading" }
  | { readonly status: "signedOut" }
  | { readonly status: "signedIn"; readonly me: Me };

export const padcodeAuthAtom = Atom.make<PadcodeAuthState>({ status: "loading" }).pipe(
  Atom.keepAlive,
  Atom.withLabel("mobile:padcode-auth"),
);

/** The signed-in user's id, or null; changes only when the user does. */
export const padcodeUserIdAtom = Atom.make((get) => {
  const auth = get(padcodeAuthAtom);
  return auth.status === "signedIn" ? auth.me.userId : null;
}).pipe(Atom.withLabel("mobile:padcode-user-id"));

export function usePadcodeAuth(): PadcodeAuthState {
  return useAtomValue(padcodeAuthAtom);
}
