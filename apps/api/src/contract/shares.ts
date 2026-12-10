import * as Schema from "effect/Schema";

import { SessionId } from "./readState.ts";

export const SHARE_DEFAULT_EXPIRES_IN = 24 * 60 * 60;
export const SHARE_MAX_EXPIRES_IN = 30 * 24 * 60 * 60;
export const GUEST_NAME_MAX_LENGTH = 80;

/** Body of `POST /shares`: the owner's session, whether the guest may send, the lifetime in seconds. */
export const CreateShare = Schema.Struct({
  sessionId: SessionId,
  allowSend: Schema.optionalKey(Schema.Boolean),
  expiresIn: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 60, maximum: SHARE_MAX_EXPIRES_IN })),
  ),
});
export type CreateShare = typeof CreateShare.Type;

/**
 * A guest link on one session. `id` is the link's secret: whoever holds `url` reads the session,
 * and sends to it when `allowSend`, until `expiresAt` or until the owner revokes the share.
 */
export interface Share {
  readonly id: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly allowSend: boolean;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly url: string;
}

/**
 * Body of `POST /shares/:id/token`: the name the guest goes by in the session, and a random id the
 * guest's browser keeps for the share so each guest is an author of its own.
 */
export const GuestTokenRequest = Schema.Struct({
  name: Schema.optionalKey(
    Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(GUEST_NAME_MAX_LENGTH)),
  ),
  guestId: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{16,64}$/))),
});
export type GuestTokenRequest = typeof GuestTokenRequest.Type;

/** The shared session as `POST /shares/:id/token` describes it next to the guest's token. */
export interface GuestShare {
  readonly paddockBaseUrl: string;
  readonly projectId: string;
  readonly agentId: string;
  readonly sessionId: string;
  readonly allowSend: boolean;
  readonly expiresAt: string;
}
