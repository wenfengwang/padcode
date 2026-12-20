import { PaddockClient, type PaddockClientOptions, type TokenScope } from "@paddockai/client";

import type { AgentScope } from "./directory.ts";

/** The SDK caches credentials per client. A server that returns must never reuse its old cache. */
export function createAgentClient({
  userId,
  scopeFor,
  ...options
}: PaddockClientOptions & {
  readonly userId: string;
  readonly scopeFor: (target: TokenScope) => AgentScope | null;
}): PaddockClient {
  const clients = new WeakMap<AgentScope, PaddockClient>();
  const request = options.fetch ?? globalThis.fetch;
  const forTarget = (target: TokenScope) => {
    const scope = scopeFor(target);
    if (scope === null || scope.userId !== userId || scope.signal.aborted)
      throw new Error("This agent is not available.");
    const known = clients.get(scope);
    if (known !== undefined) return known;
    const { signal } = scope;
    const client = new PaddockClient({
      ...options,
      token: async (target) => {
        if (signal.aborted || scopeFor(target) !== scope)
          throw new Error("This agent is not available.");
        const token = await options.token(target);
        if (
          signal.aborted ||
          token.author.id !== userId ||
          token.agents.length !== 1 ||
          token.agents[0] !== scope.environmentId ||
          token.session !== ("sessionId" in target ? target.sessionId : null)
        ) {
          throw new Error("This agent is not available.");
        }
        return token;
      },
      fetch: async (url, init) => {
        if (signal.aborted) throw signal.reason;
        const response = await request(url, {
          ...init,
          signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
        });
        if (signal.aborted) throw signal.reason;
        return response;
      },
    });
    clients.set(scope, client);
    return client;
  };

  class AccountClient extends PaddockClient {
    override agent(id: string) {
      return forTarget({ agentIds: [id] }).agent(id);
    }
    override session(id: string) {
      return forTarget({ sessionId: id }).session(id);
    }
  }
  return new AccountClient(options);
}
