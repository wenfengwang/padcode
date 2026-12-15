import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { agentCapabilitiesAtom, agentEnvironmentIdsAtom } from "./agents";
import type { ThreadRowPermissions } from "./thread-row-permissions";

/** The signed-in user operates every session of their own agents. */
export const threadRowPermissionsAtom = Atom.make(
  (get): ReadonlyMap<EnvironmentId, ThreadRowPermissions> =>
    new Map(
      [...get(agentEnvironmentIdsAtom)].map((environmentId) => [
        environmentId,
        {
          canOperateThread: true,
          triageOnly: false,
          canShareWithGuest: get(agentCapabilitiesAtom(environmentId))?.guestSharing === true,
        },
      ]),
    ),
).pipe(Atom.withLabel("thread-row-permissions"));
