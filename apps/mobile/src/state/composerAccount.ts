import { Atom } from "effect/reactivity";

import { appAtomRegistry } from "./atom-registry";
import { padcodeUserIdAtom } from "./padcodeAuthState";

// Same directory on the next sign-in, different lifetime for outstanding work.
export const composerAccountAtom = Atom.make((get) => {
  const userId = get(padcodeUserIdAtom);
  return userId === null ? null : { directory: `padcode-${encodeURIComponent(userId)}` };
}).pipe(Atom.keepAlive);

export function composerAccount() {
  return appAtomRegistry.get(composerAccountAtom);
}

export type ComposerAccount = NonNullable<ReturnType<typeof composerAccount>>;
