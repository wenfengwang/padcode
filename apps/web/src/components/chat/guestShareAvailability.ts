import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { agentCapabilitiesAtom } from "~/state/agents";

/** Whether this environment offers "Share with guest": an agent of the user's that shares. */
export const canShareWithGuestAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => get(agentCapabilitiesAtom(environmentId))?.guestSharing === true).pipe(
    Atom.withLabel(`guest-share:available:${environmentId}`),
  ),
);
