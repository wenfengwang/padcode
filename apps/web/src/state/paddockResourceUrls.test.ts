import type { PaddockClient, Session } from "@paddockai/client";
import type { AgentSessionList } from "@t3tools/client-runtime/agents/session-lists";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentSessionListAtom } from "./paddockSessions";
import { paddockResourceUrls } from "./paddockResourceUrls";

/** The tests stand in for the list's driver, the only writer of a session list. */
const listOf = (environmentId: EnvironmentId) =>
  agentSessionListAtom(environmentId) as unknown as Atom.Writable<AgentSessionList>;

const reads = vi.hoisted(() => [] as string[]);

vi.mock(import("./agents"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const scope = Atom.make({
    userId: "user",
    signal: new AbortController().signal,
    sessions: new Set(["ses_1"]),
  });
  return { ...(await original()), agentScopeAtom: () => scope as never };
});

vi.mock(import("./paddockClient"), async (original) => ({
  ...(await original()),
  readPaddockClient: () =>
    ({
      agent: () => ({
        files: {
          read: async (path: string) => {
            reads.push(path);
            return {
              data: new Uint8Array([137, 80, 78, 71]),
              size: 4,
              range: { start: 0, end: 3 },
            };
          },
        },
      }),
    }) as unknown as PaddockClient,
}));

it("reads a thread's file under its session's cwd into a Blob URL typed by its extension", async () => {
  const agentId = EnvironmentId.make("agt_files");
  appAtomRegistry.set(listOf(agentId), {
    sessions: [{ id: "ses_1", cwd: "app" } as unknown as Session],
    read: { state: "read" },
  });
  const lease = await paddockResourceUrls.open(agentId, {
    _tag: "media-file",
    threadId: ThreadId.make("ses_1"),
    path: "docs/logo.png",
  });
  expect(reads).toEqual(["/home/user/workspace/app/docs/logo.png"]);
  expect(lease.url).toMatch(/^blob:/);
  const blob = await (await fetch(lease.url)).blob();
  lease.release();
  expect(blob.type).toBe("image/png");
  expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual([137, 80, 78, 71]);
});

it("revokes a released Blob URL once the grace period has passed", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    const agentId = EnvironmentId.make("agt_files");
    const lease = await paddockResourceUrls.open(agentId, {
      _tag: "media-file",
      threadId: ThreadId.make("ses_1"),
      path: "/home/user/workspace/app/docs/logo.png",
    });
    lease.release();
    expect((await fetch(lease.url)).ok).toBe(true);
    vi.advanceTimersByTime(60_000);
    await expect(fetch(lease.url)).rejects.toThrow();
  } finally {
    vi.useRealTimers();
  }
});
