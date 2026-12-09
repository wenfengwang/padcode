import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { agentEnvironmentsAtom } from "~/state/agents";

/** Whether this environment offers "Share with guest": the agent is one of the user's own. */
export const canShareWithGuestAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const agents = get(agentEnvironmentsAtom);
    return (
      agents._tag === "Success" &&
      agents.value.some((entry) => entry.environmentId === environmentId)
    );
  }).pipe(Atom.withLabel(`guest-share:available:${environmentId}`)),
);
