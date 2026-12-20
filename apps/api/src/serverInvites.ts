import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import { ApiConfig } from "./config.ts";
import type { ServerInvite, ServerInvitePreview, ServerMembers } from "./contract/servers.ts";
import { randomToken, sha256 } from "./crypto.ts";
import { ApiError } from "./http.ts";
import { notFound, ownedAgent, paddockFor, type UserPaddock } from "./paddock.ts";
import { changed, notify, serverUnavailable } from "./servers.ts";

export const invalidInvite = new ApiError({
  status: 404,
  code: "invite_not_found",
  message: "This invitation has ended or is not valid",
});

export const members = Effect.fn("ServerInvites.members")(function* (
  owner: UserPaddock,
  agentId: string,
) {
  yield* ownedAgent(owner, agentId);
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{
    user_id: string | null;
    email: string | null;
    expires_at: Date | null;
  }>`
    SELECT m.user_id, u.email,
      CASE WHEN s.invite_expires_at > now() THEN s.invite_expires_at END AS expires_at
    FROM servers s LEFT JOIN server_members m USING (agent_id) LEFT JOIN users u USING (user_id)
    WHERE s.agent_id = ${agentId} AND s.owner_id = ${owner.userId}
    ORDER BY m.user_id
  `;
  if (!rows[0]) return yield* notFound;
  return {
    members: rows.flatMap((row) =>
      row.user_id === null ? [] : [{ userId: row.user_id, name: row.email }],
    ),
    inviteExpiresAt: rows[0].expires_at?.toISOString() ?? null,
  } satisfies ServerMembers;
});

export const replace = Effect.fn("ServerInvites.replace")(function* (
  owner: UserPaddock,
  agentId: string,
) {
  yield* ownedAgent(owner, agentId);
  const { webUrl } = yield* ApiConfig;
  const sql = yield* SqlClient.SqlClient;
  const token = `inv_${randomToken()}`;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const [row] = yield* sql<{ invite_expires_at: Date }>`
      UPDATE servers SET invite_hash = ${sha256(token)}, invite_expires_at = now() + interval '24 hours'
      WHERE agent_id = ${agentId} AND owner_id = ${owner.userId} RETURNING invite_expires_at
    `;
      if (!row) return yield* notFound;
      yield* notify([owner.userId]);
      const base = webUrl.href.endsWith("/") ? webUrl.href : `${webUrl.href}/`;
      return {
        url: new URL(`join#${token}`, base).toString(),
        expiresAt: row.invite_expires_at.toISOString(),
      } satisfies ServerInvite;
    }),
  );
});

export const revoke = Effect.fn("ServerInvites.revoke")(function* (
  owner: UserPaddock,
  agentId: string,
  memberId?: string,
) {
  yield* ownedAgent(owner, agentId);
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const rows = yield* sql`
      UPDATE servers SET invite_hash = NULL, invite_expires_at = NULL
      WHERE agent_id = ${agentId} AND owner_id = ${owner.userId} RETURNING agent_id
    `;
      if (rows.length === 0) return yield* notFound;
      if (memberId === undefined) return yield* notify([owner.userId]);
      // Include the departing member; the events commit with the removal.
      yield* changed(owner.userId, agentId);
      const removed = yield* sql`
        DELETE FROM server_members WHERE agent_id = ${agentId} AND user_id = ${memberId} RETURNING user_id
      `;
      if (removed.length === 0) return yield* notFound;
    }),
  );
});

export const open = Effect.fn("ServerInvites.open")(function* (
  userId: string,
  token: string,
  action: "preview" | "accept",
) {
  const sql = yield* SqlClient.SqlClient;
  const digest = sha256(token);
  const [target] = yield* sql<{ agent_id: string; owner_id: string }>`
    SELECT agent_id, owner_id FROM servers WHERE invite_hash = ${digest} AND invite_expires_at > now()
  `;
  if (!target) return yield* invalidInvite;
  const agent = yield* paddockFor(target.owner_id, null).pipe(
    Effect.flatMap((owner) => ownedAgent(owner, target.agent_id)),
    Effect.mapError((error) => (error.status === 404 ? invalidInvite : serverUnavailable)),
  );
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      if (action === "accept") {
        // Serialize with rotation, removal and deletion, then check expiry after acquiring the lock.
        yield* sql`SELECT 1 FROM servers WHERE agent_id = ${agent.id} FOR UPDATE`;
      }
      const [row] = yield* sql<{ expires_at: Date; joined: boolean }>`
      SELECT invite_expires_at AS expires_at, EXISTS (
        SELECT 1 FROM server_members WHERE agent_id = ${agent.id} AND user_id = ${userId}
      ) AS joined FROM servers WHERE agent_id = ${agent.id} AND invite_hash = ${digest}
        AND owner_id = ${target.owner_id} AND invite_expires_at > clock_timestamp()
    `;
      if (!row) return yield* invalidInvite;
      const isOwner = target.owner_id === userId;
      if (action === "accept" && !row.joined && !isOwner) {
        yield* sql`INSERT INTO server_members (agent_id, user_id) VALUES (${agent.id}, ${userId})`;
        yield* changed(target.owner_id, agent.id);
      }
      return {
        agentId: agent.id,
        name:
          [agent.metadata.name, agent.metadata.machineName]
            .map((value) => (typeof value === "string" ? value.trim() : ""))
            .find(Boolean) || agent.id,
        role: isOwner ? "owner" : row.joined || action === "accept" ? "member" : null,
        expiresAt: row.expires_at.toISOString(),
      } satisfies ServerInvitePreview;
    }),
  );
});
