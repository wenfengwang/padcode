import type { Agent } from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom } from "effect/reactivity";

import {
  fetchAgentConfig,
  fetchAgents,
  fetchAgentSecrets,
  fetchModelProviders,
  fetchPadcodeTemplate,
  toPadcodeApiError,
} from "../padcodeApi";

export interface AgentEnvironment {
  readonly environmentId: EnvironmentId;
  readonly agent: Agent;
}

export function agentDisplayName(agent: Agent): string {
  const name = agent.metadata.name;
  return typeof name === "string" && name.trim() !== "" ? name.trim() : agent.id;
}

export function agentMachineLabel(agent: Agent): string {
  const machineName = agent.metadata.machineName;
  return typeof machineName === "string" && machineName.trim() !== ""
    ? machineName.trim()
    : agentDisplayName(agent);
}

/** Agents the API refused a token for (404): deleted, or no longer this user's. */
export const goneAgentIdsAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("web-gone-agent-ids"),
);

export const agentEnvironmentsAtom = Atom.make((get) => {
  const gone = get(goneAgentIdsAtom);
  return Effect.tryPromise({ try: fetchAgents, catch: toPadcodeApiError }).pipe(
    Effect.map((agents) =>
      agents
        .filter((agent) => !gone.has(agent.id))
        .map((agent): AgentEnvironment => ({
          environmentId: EnvironmentId.make(agent.id),
          agent,
        })),
    ),
  );
}).pipe(Atom.withLabel("web-agent-environments"));

export const padcodeTemplateAtom = Atom.make(
  Effect.tryPromise({ try: fetchPadcodeTemplate, catch: toPadcodeApiError }),
).pipe(Atom.withLabel("padcode-api:template"));

export function canUpgradeAgent(
  agent: Agent,
  template: { readonly name: string; readonly version: number } | null,
): boolean {
  if (template === null) return false;
  return (
    agent.template === null ||
    agent.template.name !== template.name ||
    agent.template.version < template.version
  );
}

export const agentConfigAtom = Atom.family((agentId: string) =>
  Atom.make(
    Effect.tryPromise({ try: () => fetchAgentConfig(agentId), catch: toPadcodeApiError }),
  ).pipe(Atom.withLabel(`padcode-api:agent-config:${agentId}`)),
);

export const agentSecretsAtom = Atom.family((agentId: string) =>
  Atom.make(
    Effect.tryPromise({ try: () => fetchAgentSecrets(agentId), catch: toPadcodeApiError }),
  ).pipe(Atom.withLabel(`padcode-api:agent-secrets:${agentId}`)),
);

export const modelProvidersAtom = Atom.make(
  Effect.tryPromise({ try: fetchModelProviders, catch: toPadcodeApiError }),
).pipe(Atom.withLabel("padcode-api:model-providers"));
