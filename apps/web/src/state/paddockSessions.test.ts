import type { Session } from "@paddockai/client";
import type { AgentSessionList } from "@t3tools/client-runtime/agents/session-lists";
import type { EnvironmentListState } from "@t3tools/client-runtime/state/connections";
import { EnvironmentId } from "@t3tools/contracts";
import { type Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentSessionListAtom, deletedThreadWorktree, sessionQueuedAtom } from "./paddockSessions";

/** The tests stand in for the list's driver, the only writer of a session list. */
const listOf = (environmentId: EnvironmentId) =>
  agentSessionListAtom(environmentId) as unknown as Atom.Writable<AgentSessionList>;

const list = vi.fn();
vi.mock("./paddockClient", () => ({
  whenPaddockClient: () => new Promise(() => {}),

  readPaddockClient: () => ({ agent: () => ({ sessions: { list } }) }),
}));
vi.mock("./agents", async (importOriginal) => {
  const { Atom } = await import("effect/reactivity");
  const listed: EnvironmentListState = {
    isReady: true,
    entries: new Map([[EnvironmentId.make("agt_w1_delete"), { enabled: true }]]),
  };
  return {
    ...(await importOriginal<typeof import("./agents")>()),
    agentListAtom: Atom.make(listed),
  };
});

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
    atoms.set(listOf(AGENT), {
      sessions: [
        { id: "ses_1", summary: { queued: 2 } } as Session,
        { id: "ses_2", summary: { queued: 0 } } as Session,
      ],
      read: { state: "read" },
    });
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
  const listed = (sessions: ReadonlyArray<Session>, state: "reading" | "read") =>
    appAtomRegistry.set(listOf(agent), { sessions, read: { state } });

  afterEach(() => {
    list.mockReset();
    appAtomRegistry.set(listOf(agent), {
      sessions: null,
      read: { state: "reading" },
    });
  });

  it("decides from the loaded list when it is read in full or already shows the worktree shared", async () => {
    listed([deleting], "read");
    expect(await deletedThreadWorktree(agent, "ses_1")).toEqual({ orphaned: worktree });
    listed(
      [deleting, session("ses_2", ".worktrees/app/t3-1-0", "/home/user/workspace/app")],
      "reading",
    );
    expect(await deletedThreadWorktree(agent, "ses_1")).toEqual({ orphaned: null });
    expect(list).not.toHaveBeenCalled();
  });

  it("reads the pages the list has not before offering a worktree as unused", async () => {
    listed([deleting], "reading");
    list.mockReturnValue(
      pages([deleting, session("ses_9", ".worktrees/app/t3-1-0", "/home/user/workspace/app")]),
    );
    expect(await deletedThreadWorktree(agent, "ses_1")).toEqual({ orphaned: null });
    list.mockReturnValue(pages([deleting, session("ses_9", "app")]));
    expect(await deletedThreadWorktree(agent, "ses_1")).toEqual({ orphaned: worktree });
  });

  it("reports the worktree unchecked when the rest of the list cannot be read", async () => {
    listed([deleting], "reading");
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
