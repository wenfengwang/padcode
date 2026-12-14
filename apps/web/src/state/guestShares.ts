import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import { fetchShares, toPadcodeApiError } from "../padcodeApi";
import { appAtomRegistry } from "../rpc/atomRegistry";

/** The session's guest links that still work, newest first. */
export const sessionSharesAtom = Atom.family((sessionId: string) =>
  Atom.make(
    Effect.tryPromise({ try: () => fetchShares(sessionId), catch: toPadcodeApiError }),
  ).pipe(Atom.withLabel(`guest-shares:${sessionId}`)),
);

export function refreshSessionShares(sessionId: string): void {
  appAtomRegistry.refresh(sessionSharesAtom(sessionId));
}
