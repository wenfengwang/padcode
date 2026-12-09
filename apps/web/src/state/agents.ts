import type { Agent } from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import { fetchAgents, type PadcodeApiError } from "../padcodeApi";

export interface AgentEnvironment {
  readonly environmentId: EnvironmentId;
  readonly agent: Agent;
}

export const agentEnvironmentsAtom = Atom.make(
  Effect.tryPromise({ try: fetchAgents, catch: (cause) => cause as PadcodeApiError }).pipe(
    Effect.map((agents) =>
      agents.map((agent): AgentEnvironment => ({
        environmentId: EnvironmentId.make(agent.id),
        agent,
      })),
    ),
  ),
).pipe(Atom.withLabel("web-agent-environments"));
