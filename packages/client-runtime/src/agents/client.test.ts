import type { ClientToken, TokenScope } from "@paddockai/client";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import {
  createPaddockThreadCommands,
  createPaddockTitleRegeneration,
} from "../paddockThreadCommands.ts";
import { createPaddockSandboxActivity } from "../state/paddockSandbox.ts";
import { runAtomCommand } from "../state/runtime.ts";
import { createAgentDirectory, type ListedAgent } from "./directory.ts";
import { createAgentClient } from "./client.ts";

const agent = EnvironmentId.make("agt_team");
const session = "ses_team";
const scope = () => {
  const controller = new AbortController();
  return {
    userId: "user",
    environmentId: agent,
    sessions: new Set([session]),
    role: "member" as const,
    signal: controller.signal,
    controller,
  };
};

it("retires cached SDK credentials, pending tokens and existing handles on removal and rejoin", async () => {
  const first = scope();
  let access: ReturnType<typeof scope> | null = first;
  const held = Promise.withResolvers<void>();
  const token = vi.fn(async (target: TokenScope) => {
    if ("sessionId" in target) await held.promise;
    return {
      token: "example",
      author: { id: "user" },
      agents: [agent],
      session: "sessionId" in target ? session : null,
      grants: [],
      expiresAt: "2099-01-01T00:00:00Z",
    } as unknown as ClientToken;
  });
  const request = vi.fn(async () => Response.json({ id: agent }));
  const client = createAgentClient({
    baseUrl: "https://agent.example.test",
    userId: "user",
    token,
    scopeFor: () => access,
    fetch: request,
    maxRetries: 0,
  });
  const old = client.agent(agent);
  await old.get();
  await old.get();
  expect(token).toHaveBeenCalledTimes(1);
  const pending = client.session(session).get();
  access = null;
  first.controller.abort();
  held.resolve();
  await expect(pending).rejects.toThrow();
  expect(() => client.agent(agent)).toThrow();
  access = scope();
  await expect(old.get()).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(2);
  await client.agent(agent).get();
  expect(request).toHaveBeenCalledTimes(3);
  expect(token).toHaveBeenCalledTimes(3);
});

it("never renames, deletes, exports, retitles, places or restores B’s session through A when both are authorized", async () => {
  const other = EnvironmentId.make("agt_personal");
  const me = "user";
  const registry = AtomRegistry.make();
  const sandbox = createPaddockSandboxActivity({
    readAgents: async () =>
      [agent, other].map(
        (id) =>
          ({
            id,
            role: id === agent ? "member" : "owner",
            metadata: {},
            grants: ["sessions:manage"],
            sandbox: { state: "awake" },
          }) as unknown as ListedAgent,
      ),
  });
  const directory = createAgentDirectory({
    sandbox,
    label: "test",
    toError: String,
    userIdAtom: Atom.make(me),
  });
  registry.mount(directory.agentDirectoryAtom);
  await vi.waitFor(() => expect(registry.get(directory.agentListAtom).entries.size).toBe(2));
  registry.get(directory.agentScopeAtom(agent))!.sessions.add(session);
  registry.get(directory.agentScopeAtom(other))!.sessions.add("ses_other");
  const scopeFor = directory.scopeFor.bind(null, registry);
  const fetch = vi.fn(async () => Response.json({ id: session, agentId: agent }));
  const token = vi.fn(
    async () =>
      ({
        token: "member",
        author: { id: me },
        agents: [agent],
        session,
        grants: ["sessions:manage"],
        expiresAt: "2099-01-01T00:00:00Z",
      }) as unknown as ClientToken,
  );
  const client = createAgentClient({
    userId: me,
    baseUrl: "https://paddock.example.test",
    scopeFor,
    token,
    fetch,
    maxRetries: 0,
  });
  const list = vi.fn(async (_sessionId: string, _update: unknown) => undefined);
  const commands = createPaddockThreadCommands({ client: () => client, scopeFor, list });
  const regenerate = vi.fn(async () => ({ title: "new" }));
  const title = createPaddockTitleRegeneration({ regenerate, scopeFor });
  const target = {
    environmentId: other,
    input: { threadId: ThreadId.make(session), title: "wrong", currentTitle: "before" },
  };
  const options = { reportFailure: false };
  expect((await runAtomCommand(registry, commands.rename, target, options))._tag).toBe("Failure");
  expect((await runAtomCommand(registry, commands.delete, target, options))._tag).toBe("Failure");
  expect((await runAtomCommand(registry, commands.transcript, target, options))._tag).toBe(
    "Failure",
  );
  expect((await runAtomCommand(registry, title, target, options))._tag).toBe("Failure");
  expect((await runAtomCommand(registry, commands.pin, target, options))._tag).toBe("Failure");
  expect((await runAtomCommand(registry, commands.unarchive, target, options))._tag).toBe(
    "Failure",
  );
  expect(list).not.toHaveBeenCalled();
  expect(regenerate).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
  expect(token).not.toHaveBeenCalled();
  expect(
    (await runAtomCommand(registry, commands.rename, { ...target, environmentId: agent }, options))
      ._tag,
  ).toBe("Success");
  expect(token).toHaveBeenCalledWith({ sessionId: session });
  expect(fetch).toHaveBeenCalledOnce();
  expect(
    (await runAtomCommand(registry, commands.pin, { ...target, environmentId: agent }, options))
      ._tag,
  ).toBe("Success");
  expect(list).toHaveBeenCalledExactlyOnceWith(session, expect.objectContaining({ pinned: true }));
  registry.dispose();
});
