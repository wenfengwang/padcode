import type { Agent } from "@paddockai/client";
import { useAtomValue } from "@effect/atom-react";
import { AGENT_WORKSPACE_PATH } from "@t3tools/client-runtime/agent-files";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import { AsyncResult, Atom } from "effect/reactivity";

import { fetchAgents, type PadcodeApiError, toPadcodeApiError } from "../padcodeApi";
import { appAtomRegistry } from "./atom-registry";
import { padcodeUserIdAtom } from "./padcodeAuthState";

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

/** The machine an agent runs on, as a thread row names it: `metadata.machineName`, else its label. */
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

/** The signed-in user's agents, from the Padcode API (`GET /paddock/agents`); a failed read retries. */
export const agentEnvironmentsAtom = Atom.make(
  (get): AsyncResult.AsyncResult<ReadonlyArray<AgentEnvironment>, PadcodeApiError> => {
    const userId = get(padcodeUserIdAtom);
    return userId === null ? NO_AGENTS : get(userAgentsAtom(userId));
  },
).pipe(Atom.withLabel("mobile-agent-environments"));

/** Reads the signed-in user's agents again (an agent added on another device shows up). */
export function refreshAgents(): void {
  const userId = appAtomRegistry.get(padcodeUserIdAtom);
  if (userId !== null) appAtomRegistry.refresh(userAgentsAtom(userId));
}

/**
 * The user's agents in the new task's workspace slot: a new thread starts on an agent, in its
 * workspace. The project id carries the agent id, as a Paddock thread's does.
 */
export const agentProjectsAtom = Atom.make((get): ReadonlyArray<EnvironmentProject> => {
  const agents = get(agentEnvironmentsAtom);
  if (!AsyncResult.isSuccess(agents)) return [];
  return agents.value.map(({ environmentId, agent, label }) => ({
    environmentId,
    id: ProjectId.make(agent.id),
    title: label,
    workspaceRoot: AGENT_WORKSPACE_PATH,
    defaultModelSelection: null,
    scripts: [],
    createdAt: agent.createdAt,
    updatedAt: agent.createdAt,
  }));
}).pipe(Atom.withLabel("mobile-agent-projects"));

export function useAgentProjects(): ReadonlyArray<EnvironmentProject> {
  return useAtomValue(agentProjectsAtom);
}
