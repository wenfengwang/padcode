import {
  createEnvironmentShellAtoms,
  createEnvironmentSnapshotAtom,
} from "@t3tools/client-runtime/state/shell";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";
import { padcodeAuthAtom } from "./padcodeAuthState";
import { agentSessionListsAnsweredAtom } from "./paddockSessions";

export const environmentShell = createEnvironmentShellAtoms(connectionAtomRuntime);
export const environmentSnapshotAtom = createEnvironmentSnapshotAtom(environmentShell.stateAtom);

/**
 * True once the launch has what its first list shows: the stored session has been read, and a
 * signed-in user's agents and their session lists have loaded.
 */
export const shellCachesReadAtom = Atom.make((get) => {
  const auth = get(padcodeAuthAtom);
  if (auth.status === "loading") return false;
  return auth.status === "signedOut" || get(agentSessionListsAnsweredAtom);
}).pipe(Atom.withLabel("mobile-shell-caches-read"));
