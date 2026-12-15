import { useAtomValue } from "@effect/atom-react";
import type { AgentCapabilities } from "@t3tools/client-runtime/agents/capabilities";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { agentCapabilitiesAtom } from "../../state/agents";

const NO_CAPABILITIES = Atom.make<AgentCapabilities | null>(null).pipe(
  Atom.withLabel("mobile-guest-share:no-agent"),
);

/** Whether this environment offers "Share with guest": an agent of the user's that shares. */
export function useCanShareWithGuest(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null ? NO_CAPABILITIES : agentCapabilitiesAtom(environmentId),
    (capabilities) => capabilities?.guestSharing === true,
  );
}
