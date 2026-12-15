import { PaddockError, type PaddockClient, type Session } from "@paddockai/client";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  agentFileResourcePath,
  agentFileUrlAtom,
  agentFileDisplayUrl,
  agentFileUrlKey,
  readAgentFileBlob,
  readSessionAttachmentBlob,
} from "./agentFileUrls";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentSessionsAtom } from "./paddockSessions";
import { sandboxActivity } from "./sandboxActivity";

const calls = vi.hoisted(() => ({
  reads: [] as Array<{ agentId: string; path: string; range: unknown }>,
  attachments: [] as Array<{ sessionId: string; messageId: string; name: string }>,
  file: new Uint8Array() as Uint8Array,
  failure: null as unknown,
}));

vi.mock(import("./paddockClient"), async (original) => ({
  ...(await original()),
  readPaddockClient: () =>
    ({
      agent: (agentId: string) => ({
        files: {
          read: async (path: string, p: { range: { start: number; end: number } }) => {
            calls.reads.push({ agentId, path, range: p.range });
            if (calls.failure !== null) throw calls.failure;
            const end = Math.min(p.range.end, calls.file.length - 1);
            return {
              data: calls.file.slice(p.range.start, end + 1),
              size: calls.file.length,
              range: { start: p.range.start, end },
            };
          },
        },
      }),
      session: (sessionId: string) => ({
        readAttachment: async (messageId: string, name: string) => {
          calls.attachments.push({ sessionId, messageId, name });
          return { data: new TextEncoder().encode("pdf"), size: 3, range: null };
        },
      }),
    }) as unknown as PaddockClient,
}));

const agentId = EnvironmentId.make("agt_files");

beforeEach(() => {
  calls.reads = [];
  calls.attachments = [];
  calls.failure = null;
});

describe("readAgentFileBlob", () => {
  it("reads the sandbox file in ranges into a Blob typed by its extension", async () => {
    calls.file = new Uint8Array([137, 80, 78, 71]);
    const blob = await readAgentFileBlob(agentId, "/home/user/workspace/logo.png");
    expect(blob.type).toBe("image/png");
    expect(Array.from(new Uint8Array(await blob.arrayBuffer()))).toEqual([137, 80, 78, 71]);
    expect(calls.reads[0]).toMatchObject({
      agentId: "agt_files",
      path: "/home/user/workspace/logo.png",
      range: { start: 0 },
    });
  });

  it("names a failed wake with its retry time and records it", async () => {
    calls.failure = new PaddockError({
      status: 503,
      code: "unavailable",
      reason: "wake_failed",
      message: "sandbox did not start",
      details: { retryAt: "2999-01-01T00:00:00.000Z" },
    });
    await expect(readAgentFileBlob(agentId, "/home/user/workspace/a.pdf")).rejects.toThrow(
      /启动失败 · sandbox did not start/,
    );
    expect(sandboxActivity.wakeFailure(agentId)).toMatchObject({
      message: "sandbox did not start",
    });
  });
});

describe("agentFileResourcePath", () => {
  it("resolves a draft file against its workspace and a thread file against the thread's cwd", () => {
    appAtomRegistry.set(agentSessionsAtom(agentId), [
      { id: "ses_1", cwd: "/home/user/workspace/app" } as unknown as Session,
    ]);
    expect(
      agentFileResourcePath(agentId, {
        _tag: "draft-workspace-file",
        cwd: "/home/user/workspace",
        path: "a/b.png",
      }),
    ).toBe("/home/user/workspace/a/b.png");
    expect(
      agentFileResourcePath(agentId, {
        _tag: "media-file",
        threadId: ThreadId.make("ses_1"),
        path: "docs/x.png",
      }),
    ).toBe("/home/user/workspace/app/docs/x.png");
    expect(
      agentFileResourcePath(agentId, {
        _tag: "media-file",
        threadId: ThreadId.make("ses_1"),
        path: "/tmp/x.mp4",
      }),
    ).toBe("/tmp/x.mp4");
  });
});

describe("readSessionAttachmentBlob", () => {
  it("reads the attachment from the input its timeline id names", async () => {
    const blob = await readSessionAttachmentBlob("ses_1", "itm-7-0", "spec.pdf", "application/pdf");
    expect(blob.type).toBe("application/pdf");
    expect(calls.attachments).toEqual([
      { sessionId: "ses_1", messageId: "itm-7", name: "spec.pdf" },
    ]);
  });
});

describe("agentFileDisplayUrl", () => {
  it("shows an SVG from a data: URL so opening it never runs it at the app's origin", async () => {
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
    const url = await agentFileDisplayUrl(new Blob([svg], { type: "image/svg+xml" }));
    expect(url.startsWith("data:image/svg+xml;base64,")).toBe(true);
    expect(await (await fetch(url)).text()).toBe(svg);
    expect(await agentFileDisplayUrl(new Blob(["png"], { type: "image/png" }))).toMatch(/^blob:/);
  });
});

describe("agentFileUrlAtom", () => {
  it("waits while the sandbox sleeps and reads once the user acts on the agent", async () => {
    calls.file = new Uint8Array([1, 2, 3]);
    const sleeping = EnvironmentId.make("agt_sleeping");
    const atom = agentFileUrlAtom(
      agentFileUrlKey(
        sleeping,
        { _tag: "draft-workspace-file", cwd: "/home/user/workspace", path: "a.png" },
        null,
      ),
    );
    const unmount = appAtomRegistry.mount(atom);
    await expect(sandboxActivity.isAwake(sleeping).catch(() => false)).resolves.toBe(false);
    expect(calls.reads).toEqual([]);
    sandboxActivity.userAction(sleeping);
    await vi.waitFor(() => {
      const result = appAtomRegistry.get(atom);
      expect(result._tag).toBe("Success");
    });
    expect(calls.reads[0]).toMatchObject({
      agentId: "agt_sleeping",
      path: "/home/user/workspace/a.png",
    });
    unmount();
  });

  it("serves a workspace SVG preview as a data: URL", async () => {
    calls.file = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');
    const atom = agentFileUrlAtom(
      agentFileUrlKey(
        agentId,
        { _tag: "draft-workspace-file", cwd: "/home/user/workspace", path: "logo.svg" },
        null,
      ),
    );
    sandboxActivity.userAction(agentId);
    const unmount = appAtomRegistry.mount(atom);
    await vi.waitFor(() => expect(appAtomRegistry.get(atom)._tag).toBe("Success"));
    const result = appAtomRegistry.get(atom);
    expect(result._tag === "Success" && result.value.url).toMatch(/^data:image\/svg\+xml;base64,/);
    unmount();
  });
});
