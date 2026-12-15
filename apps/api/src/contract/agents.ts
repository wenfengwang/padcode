import * as Schema from "effect/Schema";

/** What an agent token allows beyond reading, as Paddock names its grants. */
export const AgentGrant = Schema.Literals([
  "sessions:send",
  "sessions:manage",
  "files:read",
  "files:write",
  "terminal",
  "usage:read",
]);
export type AgentGrant = typeof AgentGrant.Type;

/**
 * What `GET /paddock/agents` adds to each Paddock agent it lists: `grants`, the grants of the agent
 * token the Padcode API issues for that agent.
 */
export const ListedAgentGrants = Schema.Struct({ grants: Schema.Array(AgentGrant) });
export type ListedAgentGrants = typeof ListedAgentGrants.Type;
