import type { Session } from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import {
  agentSessionsAtom,
  agentSessionsPagedAtom,
  deletedThreadWorktree,
  sessionQueuedAtom,
} from "./paddockSessions";

const list = vi.fn();
vi.mock("./paddockClient", () => ({
  readPaddockClient: () => ({ agent: () => ({ sessions: { list } }) }),
}));

const AGENT = EnvironmentId.make("agt_w1_test");

const registries: AtomRegistry.AtomRegistry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
});

function registry() {
  const made = AtomRegistry.make();
  registries.push(made);
  return made;
}

describe("sessionQueuedAtom", () => {
  it("reads the queued input count Paddock lists for the session", () => {
    const atoms = registry();
    expect(atoms.get(sessionQueuedAtom(AGENT, "ses_1"))).toBe(0);
    atoms.set(agentSessionsAtom(AGENT), [
      { id: "ses_1", summary: { queued: 2 } } as Session,
      { id: "ses_2", summary: { queued: 0 } } as Session,
    ]);
    expect(atoms.get(sessionQueuedAtom(AGENT, "ses_1"))).toBe(2);
    expect(atoms.get(sessionQueuedAtom(AGENT, "ses_2"))).toBe(0);
  });
});

describe("deletedThreadWorktree", () => {
  const agent = EnvironmentId.make("agt_w1_delete");
  const worktree = "/home/user/workspace/.worktrees/app/t3-1-0";
  const session = (id: string, cwd: string, worktreeOf?: string) =>
    ({
      id,
      cwd,
      deleted: false,
      metadata: worktreeOf === undefined ? {} : { worktreeOf },
    }) as unknown as Session;
  const deleting = session("ses_1", ".worktrees/app/t3-1-0", "/home/user/workspace/app");
  const pages = (sessions: ReadonlyArray<Session>) => ({
    async *[Symbol.asyncIterator]() {
      yield* sessions;
    },
  });

  afterEach(() => {
    list.mockReset();
    appAtomRegistry.set(agentSessionsAtom(agent), null);
    appAtomRegistry.set(agentSessionsPagedAtom(agent), false);
  });

  it("decides from the loaded list when it is complete or already shows the worktree shared", async () => {
    appAtomRegistry.set(agentSessionsAtom(agent), [deleting]);
    appAtomRegistry.set(agentSessionsPagedAtom(agent), true);
    expect(await deletedThreadWorktree(agent, "ses_1")).toEqual({ orphaned: worktree });
    appAtomRegistry.set(agentSessionsPagedAtom(agent), false);
    appAtomRegistry.set(agentSessionsAtom(agent), [
      deleting,
      session("ses_2", ".worktrees/app/t3-1-0", "/home/user/workspace/app"),
    ]);
    expect(await deletedThreadWorktree(agent, "ses_1")).toEqual({ orphaned: null });
    expect(list).not.toHaveBeenCalled();
  });

  it("reads the pages the list has not before offering a worktree as unused", async () => {
    appAtomRegistry.set(agentSessionsAtom(agent), [deleting]);
    list.mockReturnValue(
      pages([deleting, session("ses_9", ".worktrees/app/t3-1-0", "/home/user/workspace/app")]),
    );
    expect(await deletedThreadWorktree(agent, "ses_1")).toEqual({ orphaned: null });
    list.mockReturnValue(pages([deleting, session("ses_9", "app")]));
    expect(await deletedThreadWorktree(agent, "ses_1")).toEqual({ orphaned: worktree });
  });

  it("reports the worktree unchecked when the rest of the list cannot be read", async () => {
    appAtomRegistry.set(agentSessionsAtom(agent), [deleting]);
    const error = new Error("offline");
    list.mockReturnValue({
      // oxlint-disable-next-line require-yield -- a list whose first page fails
      async *[Symbol.asyncIterator]() {
        throw error;
      },
    });
    expect(await deletedThreadWorktree(agent, "ses_1")).toEqual({ unchecked: worktree, error });
  });
});
