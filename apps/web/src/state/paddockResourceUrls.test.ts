import type { PaddockClient, Session } from "@paddockai/client";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentSessionsAtom } from "./paddockSessions";
import { paddockResourceUrls } from "./paddockResourceUrls";

const reads = vi.hoisted(() => [] as string[]);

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
  appAtomRegistry.set(agentSessionsAtom(agentId), [
    { id: "ses_1", cwd: "app" } as unknown as Session,
  ]);
  const url = await paddockResourceUrls.refreshUrl(
    agentId,
    { _tag: "media-file", threadId: ThreadId.make("ses_1"), path: "docs/logo.png" },
    "test",
  );
  expect(reads).toEqual(["/home/user/workspace/app/docs/logo.png"]);
  expect(url).toMatch(/^blob:/);
  const blob = await (await fetch(url)).blob();
  expect(blob.type).toBe("image/png");
  expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual([137, 80, 78, 71]);
});
