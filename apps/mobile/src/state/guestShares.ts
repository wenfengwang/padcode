import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import { padcodeShares, toPadcodeApiError } from "../padcodeApi";
import { appAtomRegistry } from "./atom-registry";

/** The session's guest links that still work, newest first. */
export const sessionSharesAtom = Atom.family((sessionId: string) =>
  Atom.make(
    Effect.tryPromise({ try: () => padcodeShares.list(sessionId), catch: toPadcodeApiError }),
  ).pipe(Atom.withLabel(`mobile-guest-shares:${sessionId}`)),
);

export function refreshSessionShares(sessionId: string): void {
  appAtomRegistry.refresh(sessionSharesAtom(sessionId));
}
