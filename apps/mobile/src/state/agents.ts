import type { Agent } from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { AsyncResult, Atom } from "effect/reactivity";

import { fetchAgents, type PadcodeApiError, toPadcodeApiError } from "../padcodeApi";
import { appAtomRegistry } from "./atom-registry";
import { padcodeAuthAtom, padcodeUserIdAtom } from "./padcodeAuthState";

/** A Paddock agent in the T3 environment slot: `environmentId` carries the agent id. */
export interface AgentEnvironment {
  readonly environmentId: EnvironmentId;
  readonly agent: Agent;
  readonly label: string;
}

function agentLabel(agent: Agent): string {
  const name = agent.metadata.name;
  return typeof name === "string" && name.trim() !== "" ? name : agent.id;
}

export function agentMachineLabel(agent: Agent): string {
  const machineName = agent.metadata.machineName;
  return typeof machineName === "string" && machineName.trim() !== ""
    ? machineName.trim()
    : agentLabel(agent);
}

const userAgentsAtom = Atom.family((userId: string) =>
  Atom.make(
    Effect.tryPromise({ try: fetchAgents, catch: toPadcodeApiError }).pipe(
      Effect.retry({ schedule: Schedule.spaced("5 seconds") }),
      Effect.map((agents) =>
        agents.map((agent): AgentEnvironment => ({
          environmentId: EnvironmentId.make(agent.id),
          agent,
          label: agentLabel(agent),
        })),
      ),
    ),
  ).pipe(Atom.withLabel(`mobile-agent-environments:${userId}`)),
);

const NO_AGENTS = AsyncResult.success<ReadonlyArray<AgentEnvironment>>([]);
const AUTH_LOADING = AsyncResult.initial<ReadonlyArray<AgentEnvironment>, PadcodeApiError>(true);

/** The signed-in user's agents, from the Padcode API (`GET /paddock/agents`); a failed read retries. */
export const agentEnvironmentsAtom = Atom.make(
  (get): AsyncResult.AsyncResult<ReadonlyArray<AgentEnvironment>, PadcodeApiError> => {
    if (get(padcodeAuthAtom).status === "loading") return AUTH_LOADING;
    const userId = get(padcodeUserIdAtom);
    return userId === null ? NO_AGENTS : get(userAgentsAtom(userId));
  },
).pipe(Atom.withLabel("mobile-agent-environments"));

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
  const userId = appAtomRegistry.get(padcodeUserIdAtom);
  if (userId !== null) appAtomRegistry.refresh(userAgentsAtom(userId));
}
