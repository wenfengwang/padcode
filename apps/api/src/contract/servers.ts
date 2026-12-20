import * as Schema from "effect/Schema";

import type { ServerRole } from "./agents.ts";

export interface ServerMembers {
  readonly members: ReadonlyArray<{ readonly userId: string; readonly name: string | null }>;
  readonly inviteExpiresAt: string | null;
}

/** Only creating or replacing an invitation returns the URL, with the token in its fragment. */
export interface ServerInvite {
  readonly url: string;
  readonly expiresAt: string;
}

export const ServerInviteRequest = Schema.Struct({
  token: Schema.String.check(Schema.isPattern(/^inv_[A-Za-z0-9_-]{43}$/)),
});
export type ServerInviteRequest = typeof ServerInviteRequest.Type;

export interface ServerInvitePreview {
  readonly agentId: string;
  readonly name: string;
  readonly role: ServerRole | null;
  readonly expiresAt: string;
}
