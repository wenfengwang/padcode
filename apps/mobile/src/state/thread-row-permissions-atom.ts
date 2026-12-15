import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { agentEnvironmentIdsAtom } from "./agents";
import { environmentCapabilityAtom } from "./environmentCapabilities";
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
          canShareWithGuest: get(environmentCapabilityAtom(environmentId, "guestSharing")),
        },
      ]),
    ),
).pipe(Atom.withLabel("thread-row-permissions"));
