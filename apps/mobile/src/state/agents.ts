import type { Agent } from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import { fetchAgents, type PadcodeApiError, toPadcodeApiError } from "../padcodeApi";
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

const userAgentsAtom = Atom.family((userId: string) =>
  Atom.make(
    Effect.tryPromise({ try: fetchAgents, catch: toPadcodeApiError }).pipe(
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

/** The signed-in user's agents, from the Padcode API (`GET /paddock/agents`). */
export const agentEnvironmentsAtom = Atom.make(
  (get): AsyncResult.AsyncResult<ReadonlyArray<AgentEnvironment>, PadcodeApiError> => {
    const userId = get(padcodeUserIdAtom);
    return userId === null ? NO_AGENTS : get(userAgentsAtom(userId));
  },
).pipe(Atom.withLabel("mobile-agent-environments"));
