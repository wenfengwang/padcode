import { PaddockError, type PaddockClient } from "@paddockai/client";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { mFallback } from "gt-i18n";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { paddockVisibleTurnItems } from "../paddockTimeline.ts";
import {
  createPaddockResourceUrls,
  isPaddockResource,
  toolOutputImageUrls,
} from "./paddockResourceUrls.ts";
import { createPaddockSandboxActivity } from "./paddockSandbox.ts";

const agentId = EnvironmentId.make("agt_files");

const calls = {
  gets: 0,
  reads: [] as Array<{ path: string; range: { start: number; end: number } }>,
  attachments: [] as Array<{ sessionId: string; messageId: string; name: string }>,
  saved: [] as Array<{ name: string; mimeType: string; bytes: number[] }>,
  released: [] as string[],
  file: new Uint8Array() as Uint8Array,
  failure: null as unknown,
  state: "awake",
};

function served(range: { start: number; end: number }) {
  const end = Math.min(range.end, calls.file.length - 1);
  return { data: calls.file.slice(range.start, end + 1), size: calls.file.length, range };
}

const client = {
  agent: () => ({
    get: async () => {
      calls.gets += 1;
      return { sandbox: { state: calls.state } };
    },
    files: {
      read: async (path: string, p: { range: { start: number; end: number } }) => {
        calls.reads.push({ path, range: p.range });
        if (calls.failure !== null) throw calls.failure;
        return served(p.range);
      },
    },
  }),
  session: (sessionId: string) => ({
    readAttachment: async (
      messageId: string,
      name: string,
      p: { range: { start: number; end: number } },
    ) => {
      calls.attachments.push({ sessionId, messageId, name });
      return served(p.range);
    },
  }),
} as unknown as PaddockClient;

function setup() {
  const registry = AtomRegistry.make();
  let minted = 0;
  const sandbox = createPaddockSandboxActivity(() => client);
  const urls = createPaddockResourceUrls({
    paddock: () => client,
    sandbox,
    registry,
    sessionCwd: (_environmentId, sessionId) =>
      sessionId === "ses_1" ? "/home/user/workspace/app" : null,
    store: {
      save: async (file, chunks) => {
        const bytes: number[] = [];
        for await (const chunk of chunks) bytes.push(...chunk);
        calls.saved.push({ ...file, bytes });
        minted += 1;
        return `mem://${minted}`;
      },
      release: (url) => calls.released.push(url),
    },
    maxBytes: 8,
    m: mFallback,
  });
  return { registry, sandbox, urls };
}

beforeEach(() => {
  calls.gets = 0;
  calls.reads = [];
  calls.attachments = [];
  calls.saved = [];
  calls.released = [];
  calls.file = new Uint8Array([1, 2, 3]);
  calls.failure = null;
  calls.state = "awake";
});

describe("isPaddockResource", () => {
  it("takes sandbox files and attachments that name their thread", () => {
    expect(isPaddockResource({ _tag: "draft-workspace-file", cwd: "/w", path: "a" })).toBe(true);
    expect(isPaddockResource({ _tag: "attachment", attachmentId: "itm-1-0" })).toBe(false);
    expect(
      isPaddockResource({
        _tag: "attachment",
        attachmentId: "itm-1-0",
        threadId: ThreadId.make("ses_1"),
      }),
    ).toBe(true);
    expect(isPaddockResource({ _tag: "project-favicon", cwd: "/w" })).toBe(false);
  });
});

describe("filePath", () => {
  it("resolves a draft file against its folder and a thread file against its session's cwd", () => {
    const { urls } = setup();
    expect(
      urls.filePath(agentId, {
        _tag: "draft-workspace-file",
        cwd: "/home/user/workspace",
        path: "a/b.png",
      }),
    ).toBe("/home/user/workspace/a/b.png");
    expect(
      urls.filePath(agentId, {
        _tag: "media-file",
        threadId: ThreadId.make("ses_1"),
        path: "x.png",
      }),
    ).toBe("/home/user/workspace/app/x.png");
    expect(
      urls.filePath(agentId, {
        _tag: "workspace-file",
        threadId: ThreadId.make("ses_1~thr_2"),
        path: "docs/y.md",
      }),
    ).toBe("/home/user/workspace/app/docs/y.md");
    expect(
      urls.filePath(agentId, {
        _tag: "media-file",
        threadId: ThreadId.make("ses_1"),
        path: "/tmp/x.mp4",
      }),
    ).toBe("/tmp/x.mp4");
  });
});

describe("urlAtom", () => {
  it("reads a sandbox file in ranges into the store once the sandbox is awake, and releases it", async () => {
    const { registry, urls } = setup();
    const atom = urls.urlAtom(agentId, {
      _tag: "draft-workspace-file",
      cwd: "/home/user/workspace",
      path: "logo.png",
    });
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    expect(AsyncResult.getOrElse(registry.get(atom), () => null)).toMatchObject({ url: "mem://1" });
    expect(calls.saved).toEqual([{ name: "logo.png", mimeType: "image/png", bytes: [1, 2, 3] }]);
    expect(calls.reads[0]).toMatchObject({
      path: "/home/user/workspace/logo.png",
      range: { start: 0 },
    });
    vi.useFakeTimers();
    try {
      unmount();
      registry.dispose();
      expect(calls.released).toEqual([]);
      vi.advanceTimersByTime(60_000);
      expect(calls.released).toEqual(["mem://1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads an attachment from the session its thread names, after the sandbox is awake", async () => {
    calls.state = "sleeping";
    const { registry, urls } = setup();
    const resource = {
      _tag: "attachment" as const,
      attachmentId: "itm-7-0",
      threadId: ThreadId.make("ses_1~thr_2"),
      fileName: "spec.pdf",
      mimeType: "application/pdf",
    };
    const atom = urls.urlAtom(agentId, resource);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(calls.gets).toBe(1));
    expect(calls.attachments).toEqual([]);
    expect(AsyncResult.isInitial(registry.get(atom))).toBe(true);
    await expect(urls.refreshUrl(agentId, resource, "open")).resolves.toBe("mem://1");
    expect(calls.attachments).toEqual([
      { sessionId: "ses_1", messageId: "itm-7", name: "spec.pdf" },
    ]);
    expect(calls.saved[0]).toMatchObject({ name: "spec.pdf", mimeType: "application/pdf" });
    unmount();
  });

  it("names a failed wake and a file over the size limit", async () => {
    const { registry, urls } = setup();
    calls.file = new Uint8Array(16);
    const tooLarge = urls.urlAtom(agentId, {
      _tag: "draft-workspace-file",
      cwd: "/w",
      path: "big.bin",
    });
    const unmountLarge = registry.mount(tooLarge);
    await vi.waitFor(() => expect(AsyncResult.isFailure(registry.get(tooLarge))).toBe(true));
    const largeResult = registry.get(tooLarge);
    expect(AsyncResult.isFailure(largeResult) && largeResult.cause).toBeTruthy();
    unmountLarge();

    calls.failure = new PaddockError({
      status: 503,
      code: "unavailable",
      reason: "wake_failed",
      message: "sandbox did not start",
      details: { retryAt: "2999-01-01T00:00:00.000Z" },
    });
    await expect(
      urls.refreshUrl(agentId, { _tag: "draft-workspace-file", cwd: "/w", path: "a.pdf" }, "save"),
    ).rejects.toThrow(/启动失败 · sandbox did not start/);
    calls.failure = null;
    calls.file = new Uint8Array(16);
    await expect(
      urls.refreshUrl(agentId, { _tag: "draft-workspace-file", cwd: "/w", path: "b.bin" }, "save"),
    ).rejects.toThrow("This file is too large to open.");
  });
});

describe("refreshUrl", () => {
  it("rereads a mounted preview and returns its URL, else replaces the URL made for the purpose", async () => {
    const { registry, urls } = setup();
    const resource = { _tag: "draft-workspace-file" as const, cwd: "/w", path: "a.png" };
    await expect(urls.refreshUrl(agentId, resource, "save")).resolves.toBe("mem://1");
    vi.useFakeTimers();
    try {
      await expect(urls.refreshUrl(agentId, resource, "save")).resolves.toBe("mem://2");
      vi.advanceTimersByTime(60_000);
      expect(calls.released).toEqual(["mem://1"]);
    } finally {
      vi.useRealTimers();
    }
    const atom = urls.urlAtom(agentId, resource);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    await expect(urls.refreshUrl(agentId, resource, "open")).resolves.toBe("mem://4");
    unmount();
  });

  it("lends a preview's URL, or the purpose's last one, unless asked to read again", async () => {
    const { registry, urls } = setup();
    const resource = {
      _tag: "attachment" as const,
      attachmentId: "itm-3-0",
      threadId: ThreadId.make("ses_1"),
      fileName: "clip.mp4",
      mimeType: "video/mp4",
    };
    const atom = urls.urlAtom(agentId, { ...resource, mimeType: "application/octet-stream" });
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    await expect(urls.refreshUrl(agentId, resource, "play", { reread: false })).resolves.toBe(
      "mem://1",
    );
    expect(calls.attachments).toHaveLength(1);
    expect(calls.saved[0]).toMatchObject({ name: "clip.mp4", mimeType: "video/mp4" });
    unmount();

    const file = { _tag: "draft-workspace-file" as const, cwd: "/w", path: "a.pdf" };
    const first = await urls.refreshUrl(agentId, file, "share", { reread: false });
    await expect(urls.refreshUrl(agentId, file, "share", { reread: false })).resolves.toBe(first);
    expect(calls.reads).toHaveLength(1);
    vi.useFakeTimers();
    try {
      urls.releasePurpose(agentId, file, "share");
      vi.advanceTimersByTime(60_000);
      expect(calls.released).toContain(first);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names a failed read to a caller that waits on a mounted preview", async () => {
    const { registry, urls } = setup();
    calls.file = new Uint8Array(16);
    const resource = { _tag: "draft-workspace-file" as const, cwd: "/w", path: "big.bin" };
    const atom = urls.urlAtom(agentId, resource);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isFailure(registry.get(atom))).toBe(true));
    await expect(urls.refreshUrl(agentId, resource, "open")).rejects.toThrow(
      "This file is too large to open.",
    );
    unmount();
  });
});

describe("awaitUrl", () => {
  it("holds a URL for a view outside atoms without waking the sandbox, until released", async () => {
    calls.state = "sleeping";
    const { registry, sandbox, urls } = setup();
    const resource = { _tag: "draft-workspace-file" as const, cwd: "/w", path: "shot.png" };
    const pending = urls.awaitUrl(agentId, resource, new AbortController().signal);
    await vi.waitFor(() => expect(calls.gets).toBe(1));
    expect(calls.reads).toEqual([]);
    sandbox.userAction(agentId);
    const { url, release } = await pending;
    expect(url).toBe("mem://1");
    vi.useFakeTimers();
    try {
      release();
      registry.dispose();
      vi.advanceTimersByTime(60_000);
      expect(calls.released).toEqual(["mem://1"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops waiting and lets go of the mount when the view goes away first", async () => {
    calls.state = "sleeping";
    const { registry, sandbox, urls } = setup();
    const resource = { _tag: "draft-workspace-file" as const, cwd: "/w", path: "shot.png" };
    const view = new AbortController();
    const pending = urls.awaitUrl(agentId, resource, view.signal);
    await vi.waitFor(() => expect(calls.gets).toBe(1));
    view.abort(new Error("unmounted"));
    await expect(pending).rejects.toThrow("unmounted");
    sandbox.userAction(agentId);
    expect(registry.get(urls.urlAtom(agentId, resource))._tag).toBe("Initial");
    expect(calls.reads).toEqual([]);
  });
});

describe("toolOutputImageUrls", () => {
  it("makes a URL of each image a Paddock tool result carries inline", () => {
    const stamp = { occurredAt: "2026-12-15T10:00:00.000Z", recordedAt: null };
    const png = "iVBORw0KGgo=";
    const toolCall = (id: string, tool: string, output: unknown) => ({
      id,
      threadId: "main",
      turnId: "trn_1",
      at: stamp,
      position: id,
      kind: "tool_call",
      tool,
      rawName: tool === "shell" ? "Bash" : "mcp__playwright__browser_take_screenshot",
      input: {},
      state: "done",
      result: { messageId: `${id}_out`, output, isError: false, at: stamp },
      progress: null,
      spawnedThreadId: null,
      continuedThreadId: null,
    });
    const items = paddockVisibleTurnItems({
      sessionId: "ses_1",
      nodes: [
        {
          kind: "turn",
          turn: {
            id: "trn_1",
            threadId: "main",
            generation: 1,
            index: 1,
            origin: "user",
            triggers: null,
            harnessTurnId: null,
            state: "completed",
            reason: null,
            error: null,
            stats: null,
            results: [],
            stoppedBy: null,
            startedAt: stamp,
            endedAt: stamp,
            position: "0000000001",
          } as never,
          entries: [
            toolCall("itm_mcp", "mcp", [
              { type: "text", text: "Took a screenshot" },
              { type: "image", data: png, mimeType: "image/png" },
              { type: "image", source: { type: "base64", media_type: "image/JPEG", data: png } },
              { type: "image", data: png, mimeType: "image/svg+xml" },
            ]),
            toolCall("itm_shell", "shell", "ok"),
          ].map((item) => ({ kind: "item" as const, item: item as never })),
        },
      ],
      threads: new Map(),
      tasks: new Map(),
      resolve: mFallback,
    }).map((projected) => projected.item);

    expect(items.map(toolOutputImageUrls)).toEqual([
      [
        { index: 0, url: `data:image/png;base64,${png}` },
        { index: 1, url: `data:image/jpeg;base64,${png}` },
      ],
      [],
    ]);
  });
});
