import { createAgentDirectory } from "@t3tools/client-runtime/agents/directory";
import { Atom } from "effect/reactivity";

import { fetchAgents, toPadcodeApiError } from "../padcodeApi";
import { appAtomRegistry } from "./atom-registry";
import { padcodeAuthAtom, padcodeUserIdAtom } from "./padcodeAuthState";
import { sandboxActivity } from "./sandboxActivity";

const signedInUserAtom = Atom.make((get): string | null | undefined =>
  get(padcodeAuthAtom).status === "loading" ? undefined : get(padcodeUserIdAtom),
).pipe(Atom.withLabel("mobile-agent-directory-user"));

export const {
  agentDirectoryAtom,
  agentEntryAtom,
  agentListAtom,
  agentEnvironmentIdsAtom,
  agentConnectionPhaseAtom,
  refreshAgentDirectory,
} = createAgentDirectory({
  fetchAgents,
  toError: toPadcodeApiError,
  sandbox: sandboxActivity,
  userIdAtom: signedInUserAtom,
  label: "mobile-agent-directory",
});

export const isAgentEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): boolean | null => {
    const agents = get(agentEnvironmentsAtom);
    return AsyncResult.isSuccess(agents)
      ? agents.value.some((agent) => agent.environmentId === environmentId)
      : null;
  }).pipe(Atom.withLabel(`mobile-agent-environment:${environmentId}`)),
);

/** Reads the signed-in user's agents again (an agent added on another device shows up). */
export function refreshAgents(): void {
  refreshAgentDirectory(appAtomRegistry);
}
