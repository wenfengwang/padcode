import type { Agent, ClientTokenRequest } from "@paddockai/server";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/sql/SqlClient";

import type { AgentDirectoryFields, ServerRole } from "./contract/agents.ts";
import * as Events from "./events.ts";
import { ApiError } from "./http.ts";
import {
  call,
  getSession,
  listPadcodeAgents,
  notFound,
  ownedAgent,
  paddockFor,
  registerServer,
  type UserPaddock,
} from "./paddock.ts";
import type { SessionUser } from "./store.ts";

interface ServerAccess {
  readonly owner: UserPaddock;
  readonly agent: Agent;
  readonly role: ServerRole;
}

export const serverUnavailable = new ApiError({
  status: 503,
  code: "server_unavailable",
  message: "The server's Paddock connection is unavailable",
});

const memberAccess = Effect.fn("Servers.memberAccess")(
  function* (ownerId: string, agentId: string) {
    const owner = yield* paddockFor(ownerId, null);
    const agent = yield* ownedAgent(owner, agentId);
    return { owner, agent, role: "member" } satisfies ServerAccess;
  },
  Effect.catchIf(
    (error) => error.status !== 404,
    () => Effect.fail(serverUnavailable),
  ),
);

/** `owner` supplies the resource credential only. The caller remains the author of their work. */
export const serverAccess = Effect.fn("Servers.serverAccess")(function* (
  userId: string,
  agentId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [member] = yield* sql<{ owner_id: string }>`
    SELECT owner_id FROM server_members JOIN servers USING (agent_id)
    WHERE user_id = ${userId} AND agent_id = ${agentId}
  `;
  if (member) return yield* memberAccess(member.owner_id, agentId);
  const owner = yield* paddockFor(userId, null);
  const agent = yield* ownedAgent(owner, agentId);
  return { owner, agent, role: "owner" } satisfies ServerAccess;
});

const memberships = Effect.fn("Servers.memberships")(function* (userId: string) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{ agent_id: string; owner_id: string; project_id: string }>`
    SELECT agent_id, owner_id, project_id FROM server_members JOIN servers USING (agent_id)
    WHERE user_id = ${userId} ORDER BY owner_id, agent_id
  `;
});

export const listServers = Effect.fn("Servers.listServers")(function* (user: UserPaddock) {
  const owned = yield* listPadcodeAgents(user);
  const joined = yield* Effect.forEach(
    yield* memberships(user.userId),
    (row) =>
      memberAccess(row.owner_id, row.agent_id).pipe(
        Effect.match({
          onSuccess: ({ agent, role }) => ({ agent, role }),
          onFailure: (error) => (error.status === 404 ? undefined : row.agent_id),
        }),
      ),
    { concurrency: 4 },
  );
  return {
    data: [
      ...owned.map((agent) => ({ agent, role: "owner" as const })),
      ...joined.filter((entry) => typeof entry === "object"),
    ],
    unavailableAgentIds: joined.filter((entry) => typeof entry === "string"),
  };
});

export const directory = Effect.fn("Servers.directory")(function* (user: UserPaddock) {
  const { data, unavailableAgentIds } = yield* listServers(user);
  if (data.length === 0) return { data: [], unavailableAgentIds };

  // A membership can be revoked while listServers is reading the agent from Paddock.
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ agent_id: string; member_count: number }>`
    SELECT s.agent_id, count(m.user_id)::int + 1 AS member_count
    FROM servers s LEFT JOIN server_members m USING (agent_id)
    WHERE s.agent_id IN ${sql.in(data.map(({ agent }) => agent.id))}
    GROUP BY s.agent_id
    HAVING s.owner_id = ${user.userId} OR bool_or(m.user_id = ${user.userId})
  `;
  const counts = new Map(rows.map((row) => [row.agent_id, row.member_count]));
  const listed: Array<Agent & Required<AgentDirectoryFields>> = [];
  for (const { agent, role } of data) {
    const memberCount = counts.get(agent.id);
    if (memberCount !== undefined)
      listed.push({ ...agent, role, grants: agentGrants, memberCount });
  }
  return { data: listed, unavailableAgentIds };
});

const sessionOnServer = Effect.fn("Servers.sessionOnServer")(function* (
  userId: string,
  sessionId: string,
  agentId: string,
) {
  const access = yield* serverAccess(userId, agentId);
  const session = yield* getSession(access.owner, sessionId).pipe(
    Effect.catchIf(
      (error) => access.role === "member" && error.status !== 404,
      () => Effect.fail(serverUnavailable),
    ),
  );
  if (session.agentId !== agentId) return yield* notFound;
  return { ...access, session };
});

/** The SDK asks with just a session id. A stream cursor is a lookup hint, never an authorization. */
export const sessionAccess = Effect.fn("Servers.sessionAccess")(function* (
  userId: string,
  sessionId: string,
  agentId?: string,
) {
  if (agentId !== undefined) return yield* sessionOnServer(userId, sessionId, agentId);
  const sql = yield* SqlClient.SqlClient;
  const joined = yield* memberships(userId);
  const projects = new Map(joined.map((row) => [row.owner_id, row.project_id]));
  const ownerIds = [userId, ...projects.keys()];
  const [hint] = yield* sql<{ agent_id: string }>`
    SELECT c.agent_id FROM stream_cursors c JOIN servers s USING (agent_id)
    WHERE c.session_id = ${sessionId} AND c.user_id IN ${sql.in(ownerIds)}
      AND (s.owner_id = ${userId} OR EXISTS (
        SELECT 1 FROM server_members m WHERE m.agent_id = c.agent_id AND m.user_id = ${userId}
      )) LIMIT 1
  `;
  if (hint) return yield* sessionOnServer(userId, sessionId, hint.agent_id);

  // A new session can precede its first cursor. Probe one credential at a time; only a
  // definitive miss rules out the rest of that project. Always use the actual owner on a hit.
  const missing = new Set<string>();
  let unavailable = false;
  for (const candidate of ownerIds) {
    const projectId = projects.get(candidate);
    if (projectId && missing.has(projectId)) continue;
    const found = yield* Effect.gen(function* () {
      const owner = yield* paddockFor(candidate, null);
      const session = yield* getSession(owner, sessionId);
      return { owner, session };
    }).pipe(
      Effect.catch((error) => {
        if (error.status === 404) {
          if (projectId) missing.add(projectId);
          return Effect.undefined;
        }
        if (error.status === 403 && candidate === userId) return Effect.undefined;
        if (candidate === userId) return Effect.fail(error);
        unavailable = true;
        return Effect.undefined;
      }),
    );
    if (!found) continue;
    const { owner, session } = found;
    const member = joined.find((row) => row.agent_id === session.agentId);
    if (member && member.owner_id !== candidate)
      return yield* sessionOnServer(userId, sessionId, session.agentId);
    if (!member && candidate !== userId) return yield* notFound;
    const agent = yield* ownedAgent(owner, session.agentId).pipe(
      Effect.catchIf(
        (error) => !!member && error.status !== 404,
        () => Effect.fail(serverUnavailable),
      ),
    );
    return { owner, agent, role: member ? ("member" as const) : ("owner" as const), session };
  }
  return yield* unavailable ? serverUnavailable : notFound;
});

export const mintToken = Effect.fn("Servers.mintToken")(function* (
  actor: SessionUser,
  scope:
    | { readonly sessionId: string; readonly agentId?: string }
    | { readonly agentIds: ReadonlyArray<string> },
) {
  const targets =
    "sessionId" in scope
      ? [yield* sessionAccess(actor.userId, scope.sessionId, scope.agentId)]
      : yield* Effect.forEach(new Set(scope.agentIds), (id) => serverAccess(actor.userId, id), {
          concurrency: 4,
        });
  const first = targets[0];
  if (
    !first ||
    targets.some(
      ({ owner }) =>
        owner.userId !== first.owner.userId || owner.projectId !== first.owner.projectId,
    )
  )
    return yield* notFound;
  const { owner, role } = first;
  const ids = targets.map(({ agent }) => agent.id);
  const request: ClientTokenRequest = {
    ...("sessionId" in scope
      ? { session: scope.sessionId, grants: ["sessions:manage"] }
      : { agents: ids, grants: [...agentGrants] }),
    author: { id: actor.userId, name: actor.email },
    ttlSeconds: role === "member" ? 60 : 3600,
  };
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      // Serialize mint/renew with removal and deletion. No stale access decision can mint after either commits.
      const servers = yield* sql`
      SELECT agent_id FROM servers WHERE agent_id IN ${sql.in(ids)} AND owner_id = ${owner.userId}
      AND project_id = ${owner.projectId} ORDER BY agent_id FOR SHARE
    `;
      if (servers.length !== ids.length) return yield* notFound;
      if (role === "member") {
        const members = yield* sql`
        SELECT agent_id FROM server_members WHERE agent_id IN ${sql.in(ids)} AND user_id = ${actor.userId}
      `;
        if (members.length !== ids.length) return yield* notFound;
      }
      const token = yield* call((signal) => owner.project.tokens.create(request, { signal })).pipe(
        Effect.catchIf(
          (error) => role === "member" && error.status !== 404 && error.status !== 400,
          () => Effect.fail(serverUnavailable),
        ),
      );
      if (
        !token.token?.trim() ||
        token.projectId !== owner.projectId ||
        token.session !== ("sessionId" in scope ? scope.sessionId : null) ||
        token.author.id !== actor.userId ||
        token.agents.length !== ids.length ||
        !ids.every((id) => token.agents.includes(id))
      ) {
        return yield* serverUnavailable;
      }
      return token;
    }),
  );
});

const agentGrants = [
  "sessions:manage",
  "files:read",
  "files:write",
  "terminal",
  "usage:read",
] as const;

export const notify = Effect.fn("Servers.notify")(function* (userIds: ReadonlyArray<string>) {
  for (const userId of [...new Set(userIds)].sort())
    yield* Events.publish(userId, { type: "servers.changed" });
});

export const created = Effect.fn("Servers.created")(function* (owner: UserPaddock, agent: Agent) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      yield* registerServer(owner, agent);
      yield* notify([owner.userId]);
    }),
  );
});

export const changed = Effect.fn("Servers.changed")(function* (ownerId: string, agentId: string) {
  const sql = yield* SqlClient.SqlClient;
  const members = yield* sql<{
    user_id: string;
  }>`SELECT user_id FROM server_members WHERE agent_id = ${agentId}`;
  yield* notify([ownerId, ...members.map((member) => member.user_id)]);
});

export const deleteServer = Effect.fn("Servers.deleteServer")(function* (
  owner: UserPaddock,
  agentId: string,
) {
  yield* ownedAgent(owner, agentId);
  const sql = yield* SqlClient.SqlClient;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const rows =
        yield* sql`SELECT 1 FROM servers WHERE agent_id = ${agentId} AND owner_id = ${owner.userId} FOR UPDATE`;
      if (rows.length === 0) return yield* notFound;
      yield* call((signal) => owner.paddock.agent(agentId).delete({ signal }));
      yield* changed(owner.userId, agentId);
      yield* sql`DELETE FROM servers WHERE agent_id = ${agentId}`;
      yield* sql`DELETE FROM shares WHERE agent_id = ${agentId}`;
    }),
  );
});
