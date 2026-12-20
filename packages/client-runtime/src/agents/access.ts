import type { ClientToken, Grant, TokenScope } from "@paddockai/client";
import {
  type AuthEnvironmentScope,
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthOrchestrationOperateScope,
  type AuthSessionState,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { mFallback, msg, type M } from "gt-i18n";

import type { AgentDirectory, AgentEntry } from "./directory.ts";

/**
 * What the signed-in user may do on an agent: the grants the agent directory lists for it, as the
 * latest agent token carries them. `sessions:send` alone allows nothing here, since T3's
 * thread-operate scope also creates, renames and deletes threads, which needs `sessions:manage`.
 */
export interface AgentAccess {
  readonly canReadFiles: boolean;
  readonly canWriteFiles: boolean;
  readonly canOperateThreads: boolean;
  readonly canUseTerminal: boolean;
  /** The agent's usage, which Paddock answers only with `usage:read`. */
  readonly canReadUsage: boolean;
  readonly isPending: boolean;
  readonly error: string | null;
}

/** How an agent authenticates in the T3 views: no T3 sign-in, only the Padcode session. */
export const AGENT_AUTH: AuthSessionState["auth"] = {
  policy: "remote-reachable",
  bootstrapMethods: [],
  sessionMethods: [],
  sessionCookieName: "padcode",
};

/**
 * The T3 scopes an agent's access stands for, so T3's permission checks answer for agents. A T3
 * scope whose path has no Paddock counterpart (settings, providers, maintenance, preview, relay,
 * access, source control, T3 terminals, orchestration reads) is never granted.
 */
function agentSessionScopes(access: AgentAccess): ReadonlyArray<AuthEnvironmentScope> {
  return [
    ...(access.canOperateThreads ? [AuthOrchestrationOperateScope] : []),
    ...(access.canReadFiles ? [AuthFilesystemReadScope] : []),
    ...(access.canWriteFiles ? [AuthFilesystemWriteScope] : []),
  ];
}

export function agentSessionState(access: AgentAccess): AuthSessionState {
  const permissions = [...agentSessionScopes(access)];
  return { authenticated: true, auth: AGENT_AUTH, scopes: permissions, permissions };
}

function accessFromGrants(grants: ReadonlyArray<Grant>): AgentAccess {
  return {
    canReadFiles: grants.includes("files:read"),
    canWriteFiles: grants.includes("files:write"),
    canOperateThreads: grants.includes("sessions:manage"),
    canUseTerminal: grants.includes("terminal"),
    canReadUsage: grants.includes("usage:read"),
    isPending: false,
    error: null,
  };
}

const denied = (error: string | null, isPending = false): AgentAccess => ({
  canReadFiles: false,
  canWriteFiles: false,
  canOperateThreads: false,
  canUseTerminal: false,
  canReadUsage: false,
  isPending,
  error,
});

/** How the Padcode API refused an agent token, by its HTTP status; null for any other failure. */
export function agentTokenRefusal(
  status: number,
  code?: string,
): "not-found" | "denied" | "unavailable" | null {
  if (status === 503 && code === "server_unavailable") return "unavailable";
  return status === 404 ? "not-found" : status === 401 || status === 403 ? "denied" : null;
}

/** The last agent token answer for a listed agent: its grants, or null when it was refused. */
interface TokenOutcome {
  readonly agent: AgentEntry["agent"];
  readonly grants: ReadonlyArray<Grant> | null;
}

/**
 * Each agent's access, from the grants the agent directory lists for it. An agent token fetched
 * since the list was read replaces them, and a refused one is an error until one is issued.
 */
export function createAgentAccess<E>(input: {
  readonly directory: Pick<
    AgentDirectory<E>,
    | "agentDirectoryAtom"
    | "agentEntryAtom"
    | "agentListAtom"
    | "refreshAgentDirectory"
    | "agentUnavailableAtom"
    | "agentScopeAtom"
    | "scopeFor"
    | "suspendAgent"
  >;
  readonly label: string;
  readonly resolve?: M;
}) {
  const resolve = input.resolve ?? mFallback;
  const tokenOutcomeAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<TokenOutcome | null>(null).pipe(
      Atom.keepAlive,
      Atom.withLabel(`${input.label}:token:${environmentId}`),
    ),
  );

  const recordOutcome = (
    registry: AtomRegistry.AtomRegistry,
    scope: TokenScope,
    grants: ReadonlyArray<Grant> | null,
  ): void => {
    if (!("agentIds" in scope)) return;
    for (const agentId of scope.agentIds) {
      const environmentId = EnvironmentId.make(agentId);
      const entry = registry.get(input.directory.agentEntryAtom(environmentId));
      if (entry !== null)
        registry.set(tokenOutcomeAtom(environmentId), { agent: entry.agent, grants });
    }
  };

  const recordToken = (
    registry: AtomRegistry.AtomRegistry,
    scope: TokenScope,
    token: Pick<ClientToken, "grants">,
  ): void => recordOutcome(registry, scope, token.grants);

  /**
   * The Paddock client's token callback over `fetchToken`: it records each agent token's grants
   * and each refusal (not found, unauthenticated or forbidden); one refused as not found reads the
   * agents again. Any other failure says nothing about access and keeps the last grants.
   */
  const tokenCallback =
    <T extends Pick<ClientToken, "grants">>(source: {
      readonly registry: AtomRegistry.AtomRegistry;
      readonly fetchToken: (scope: TokenScope) => Promise<T>;
      readonly refusal: (cause: unknown) => ReturnType<typeof agentTokenRefusal>;
    }) =>
    (scope: TokenScope): Promise<T> => {
      const access =
        "agentIds" in scope
          ? scope.agentIds.map((id) =>
              source.registry.get(input.directory.agentScopeAtom(EnvironmentId.make(id))),
            )
          : [input.directory.scopeFor(source.registry, scope)];
      const current = () => access.every((entry) => entry !== null && !entry.signal.aborted);
      if (!current()) return Promise.reject(new Error("This agent is not available."));
      return source.fetchToken(scope).then(
        (token) => {
          if (!current()) throw new Error("This agent is not available.");
          recordToken(source.registry, scope, token);
          return token;
        },
        (cause: unknown) => {
          if (!current()) throw cause;
          const refusal = source.refusal(cause);
          if (refusal === "unavailable") {
            for (const entry of access) {
              if (entry !== null) input.directory.suspendAgent(source.registry, entry);
            }
            throw cause;
          }
          if (refusal !== null) recordOutcome(source.registry, scope, null);
          if (refusal === "not-found") {
            input.directory.refreshAgentDirectory(source.registry);
          }
          throw cause;
        },
      );
    };

  const agentAccessAtom = Atom.family((environmentId: EnvironmentId | null) =>
    Atom.make((get): AgentAccess => {
      if (environmentId === null) return denied(null);
      const directory = get(input.directory.agentDirectoryAtom);
      const agents = Option.getOrNull(AsyncResult.value(directory));
      if (agents === null) {
        return AsyncResult.isFailure(directory)
          ? denied(resolve(msg("The agents could not be loaded.")))
          : denied(null, true);
      }
      if (get(input.directory.agentUnavailableAtom(environmentId))) return denied(null, true);
      const entry = agents.find((candidate) => candidate.environmentId === environmentId);
      const token = entry === undefined ? null : get(tokenOutcomeAtom(environmentId));
      const grants =
        token !== null && token.agent === entry?.agent
          ? token.grants
          : (entry?.agent.grants ?? null);
      const next =
        grants === null
          ? denied(resolve(msg("This agent is not available.")))
          : accessFromGrants(grants);
      const previous = Option.getOrNull(get.self<AgentAccess>());
      return previous !== null &&
        (Object.keys(next) as Array<keyof AgentAccess>).every((key) => previous[key] === next[key])
        ? previous
        : next;
    }).pipe(Atom.withLabel(`${input.label}:access:${environmentId}`)),
  );

  /** An agent's T3 session state from its access; null for an id that is not a listed agent. */
  const agentSessionStateAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): AsyncResult.AsyncResult<AuthSessionState> | null => {
      if (get(input.directory.agentUnavailableAtom(environmentId)))
        return AsyncResult.initial(true);
      if (!get(input.directory.agentListAtom).entries.has(environmentId)) return null;
      const access = get(agentAccessAtom(environmentId));
      return access.isPending
        ? AsyncResult.initial(true)
        : AsyncResult.success(agentSessionState(access));
    }).pipe(Atom.withLabel(`${input.label}:session-state:${environmentId}`)),
  );

  return { agentAccessAtom, agentSessionStateAtom, recordToken, tokenCallback };
}
