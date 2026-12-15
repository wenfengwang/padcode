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

import type { AgentDirectory } from "./directory.ts";

/** What the signed-in user may do on an agent: the grants on the agent token the Padcode API issues. */
export interface AgentAccess {
  readonly canReadFiles: boolean;
  readonly canWriteFiles: boolean;
  /** sessions:manage */
  readonly canOperateThreads: boolean;
  readonly canUseTerminal: boolean;
  readonly canReadUsage: boolean;
  readonly isPending: boolean;
  readonly error: string | null;
}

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

const AGENT_SESSION_AUTH: AuthSessionState["auth"] = {
  policy: "remote-reachable",
  bootstrapMethods: [],
  sessionMethods: [],
  sessionCookieName: "padcode",
};

export function agentSessionState(access: AgentAccess): AuthSessionState {
  const permissions = [...agentSessionScopes(access)];
  return { authenticated: true, auth: AGENT_SESSION_AUTH, scopes: permissions, permissions };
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

/**
 * Each agent's access, from the grants on the last agent token the app's token callback fetched
 * (`recordToken`). Until a token for the agent has been seen its access is pending.
 */
export function createAgentAccess<E>(input: {
  readonly directory: Pick<
    AgentDirectory<E>,
    "agentDirectoryAtom" | "agentListAtom" | "refreshAgentDirectory"
  >;
  readonly label: string;
  readonly resolve?: M;
}) {
  const resolve = input.resolve ?? mFallback;
  const grantsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make<ReadonlyArray<Grant> | null>(null).pipe(
      Atom.keepAlive,
      Atom.withLabel(`${input.label}:grants:${environmentId}`),
    ),
  );

  const recordToken = (
    registry: AtomRegistry.AtomRegistry,
    scope: TokenScope,
    token: Pick<ClientToken, "grants">,
  ): void => {
    if (!("agentIds" in scope)) return;
    for (const agentId of scope.agentIds) {
      registry.set(grantsAtom(EnvironmentId.make(agentId)), token.grants);
    }
  };

  /**
   * The Paddock client's token callback over `fetchToken`: it records each agent token's grants,
   * and an agent token refused as not found reads the agents again.
   */
  const tokenCallback =
    <T extends Pick<ClientToken, "grants">>(source: {
      readonly registry: AtomRegistry.AtomRegistry;
      readonly fetchToken: (scope: TokenScope) => Promise<T>;
      readonly isNotFound: (cause: unknown) => boolean;
    }) =>
    (scope: TokenScope): Promise<T> =>
      source.fetchToken(scope).then(
        (token) => {
          recordToken(source.registry, scope, token);
          return token;
        },
        (cause: unknown) => {
          if ("agentIds" in scope && source.isNotFound(cause)) {
            input.directory.refreshAgentDirectory(source.registry);
          }
          throw cause;
        },
      );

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
      if (!agents.some((entry) => entry.environmentId === environmentId)) {
        return denied(resolve(msg("This agent is not available.")));
      }
      const grants = get(grantsAtom(environmentId));
      const previous = Option.getOrNull(get.self<AgentAccess>());
      const next = grants === null ? denied(null, true) : accessFromGrants(grants);
      return previous !== null &&
        (Object.keys(next) as Array<keyof AgentAccess>).every((key) => previous[key] === next[key])
        ? previous
        : next;
    }).pipe(Atom.withLabel(`${input.label}:access:${environmentId}`)),
  );

  /** An agent's T3 session state from its access; null for an id that is not a listed agent. */
  const agentSessionStateAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get): AsyncResult.AsyncResult<AuthSessionState> | null => {
      if (!get(input.directory.agentListAtom).entries.has(environmentId)) return null;
      const access = get(agentAccessAtom(environmentId));
      return access.isPending
        ? AsyncResult.initial(true)
        : AsyncResult.success(agentSessionState(access));
    }).pipe(Atom.withLabel(`${input.label}:session-state:${environmentId}`)),
  );

  return { agentAccessAtom, agentSessionStateAtom, recordToken, tokenCallback };
}
