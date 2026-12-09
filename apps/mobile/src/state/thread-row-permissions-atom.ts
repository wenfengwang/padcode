import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { agentEnvironmentIdsAtom } from "./paddockSessions";
import type { ThreadRowPermissions } from "./thread-row-permissions";

const AGENT_THREAD_ROW_PERMISSIONS: ThreadRowPermissions = {
  canOperateThread: true,
  triageOnly: false,
  canShareWithGuest: false,
};

/** The signed-in user operates every session of their own agents. */
export const threadRowPermissionsAtom = Atom.make(
  (get): ReadonlyMap<EnvironmentId, ThreadRowPermissions> =>
    new Map(
      [...get(agentEnvironmentIdsAtom)].map((environmentId) => [
        environmentId,
        AGENT_THREAD_ROW_PERMISSIONS,
      ]),
    ),
).pipe(Atom.withLabel("thread-row-permissions"));
