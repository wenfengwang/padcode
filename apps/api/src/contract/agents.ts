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

export const ServerRole = Schema.Literals(["owner", "member"]);
export type ServerRole = typeof ServerRole.Type;

/** The Padcode role controls server management, independently of the Paddock token's grants. */
export const AgentDirectoryFields = Schema.Struct({
  role: ServerRole,
  grants: Schema.Array(AgentGrant),
  /** Includes the owner. A missing count is unknown, not an owner-only server. */
  memberCount: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))),
});
export type AgentDirectoryFields = typeof AgentDirectoryFields.Type;
