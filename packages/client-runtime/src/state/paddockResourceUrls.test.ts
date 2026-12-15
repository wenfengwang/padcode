import { PaddockError, type PaddockClient } from "@paddockai/client";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH } from "@t3tools/shared/toolOutput";
import { mFallback } from "gt-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  createPaddockResourceOpener,
  createPaddockResourceUrls,
  isPaddockResource,
  type PaddockResourceGate,
  toolOutputImageUrls,
} from "./paddockResourceUrls.ts";

const agentId = EnvironmentId.make("agt_files");
const thread = ThreadId.make("ses_1~thr_2");

interface Harness {
  file: Uint8Array;
  failure: unknown;
  awake: boolean;
  reads: Array<{ readonly path: string; readonly start: number }>;
  attachmentReads: Array<{ readonly sessionId: string; readonly messageId: string }>;
  written: Array<{ readonly name: string; readonly mimeType: string; readonly bytes: number[] }>;
  freed: string[];
  kept: Map<string, { readonly url: string }>;
  listeners: Set<() => void>;
  userActions: number;
  pendingRead: PromiseWithResolvers<void> | null;
}

let h: Harness;

function served(range: { start: number; end: number }) {
  const end = Math.min(range.end, h.file.length - 1);
  return { data: h.file.slice(range.start, end + 1), size: h.file.length, range };
}

async function readFile(
  path: string,
  { range }: { range: { start: number; end: number } },
  request: { signal: AbortSignal },
) {
  h.reads.push({ path, start: range.start });
  if (h.pendingRead !== null) await h.pendingRead.promise;
  request.signal.throwIfAborted();
  if (h.failure !== null) throw h.failure;
  return served(range);
}

const client = {
  agent: () => ({ files: { read: readFile } }),
  session: (sessionId: string) => ({
    readAttachment: async (
      messageId: string,
      _name: string,
      p: { range: { start: number; end: number } },
      request: { signal: AbortSignal },
    ) => {
      h.attachmentReads.push({ sessionId, messageId });
      request.signal.throwIfAborted();
      if (h.failure !== null) throw h.failure;
      return served(p.range);
    },
  }),
} as unknown as PaddockClient;

const gate: PaddockResourceGate = {
  isAwake: async () => h.awake,
  onAwake: (_environmentId, listener) => {
    h.listeners.add(listener);
    return () => h.listeners.delete(listener);
  },
  userAction: () => {
    h.userActions += 1;
    h.awake = true;
    for (const listener of Array.from(h.listeners)) listener();
  },
  reportFailure: () => false,
  wakeFailure: () => null,
};

let minted = 0;
async function collect(chunks: AsyncIterable<Uint8Array>) {
  const bytes: number[] = [];
  for await (const chunk of chunks) bytes.push(...chunk);
  return bytes;
}

function setup() {
  const resources = createPaddockResourceUrls({
    paddock: () => client,
    gate,
    sessionCwd: () => "/home/user/workspace/app",
    store: {
      write: async (file, chunks) => {
        const bytes = await collect(chunks);
        h.written.push({ ...file, bytes });
        const url = `mem://${(minted += 1)}`;
        return { url, free: () => h.freed.push(url) };
      },
      kept: async (key) => {
        const kept = h.kept.get(key);
        return kept === undefined ? null : { url: kept.url, free: () => {} };
      },
      keep: async (key, file, chunks) => {
        const bytes = await collect(chunks);
        h.written.push({ ...file, bytes });
        const url = `kept://${(minted += 1)}`;
        h.kept.set(key, { url });
        return { url, free: () => {} };
      },
      forget: async (key) => {
        h.kept.delete(key);
      },
    },
    maxBytes: 8,
    m: mFallback,
  });
  return { registry: AtomRegistry.make(), resources };
}

const file = { _tag: "draft-workspace-file" as const, cwd: "/w", path: "notes.txt" };
const image = {
  _tag: "attachment" as const,
  attachmentId: "itm-7-0",
  threadId: thread,
  fileName: "shot.png",
};

beforeEach(() => {
  minted = 0;
  h = {
    file: new Uint8Array([1, 2, 3]),
    failure: null,
    awake: true,
    reads: [],
    attachmentReads: [],
    written: [],
    freed: [],
    kept: new Map(),
    listeners: new Set(),
    userActions: 0,
    pendingRead: null,
  };
});

afterEach(() => {
  vi.useRealTimers();
});

describe("isPaddockResource", () => {
  it("takes sandbox files and attachments that name their thread", () => {
    expect(isPaddockResource(file)).toBe(true);
    expect(isPaddockResource({ _tag: "attachment", attachmentId: "itm-1-0" })).toBe(false);
    expect(isPaddockResource(image)).toBe(true);
    expect(isPaddockResource({ _tag: "project-favicon", cwd: "/w" })).toBe(false);
  });
});

describe("view", () => {
  it("waits without waking a sleeping sandbox, then reads once it is awake", async () => {
    h.awake = false;
    const { registry, resources } = setup();
    const atom = resources.view(agentId, file);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(h.listeners.size).toBe(1));
    const waiting = registry.get(atom);
    expect(AsyncResult.isInitial(waiting) && !waiting.waiting).toBe(true);
    expect(h.reads).toEqual([]);
    expect(h.userActions).toBe(0);

    h.awake = true;
    for (const listener of Array.from(h.listeners)) listener();
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    expect(h.reads[0]).toMatchObject({ path: "/w/notes.txt", start: 0 });
    expect(h.listeners.size).toBe(0);
    unmount();
  });

  it("shows a kept image attachment while the sandbox sleeps, reading nothing", async () => {
    h.awake = false;
    const { registry, resources } = setup();
    const first = registry.mount(resources.view(agentId, image));
    gate.userAction(agentId);
    await vi.waitFor(() => expect(h.kept.size).toBe(1));
    first();

    const fresh = setup();
    h.awake = false;
    h.attachmentReads = [];
    const atom = fresh.resources.view(agentId, { ...image, mimeType: "application/octet-stream" });
    const unmount = fresh.registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(fresh.registry.get(atom))).toBe(true));
    expect(h.attachmentReads).toEqual([]);
    expect(h.listeners.size).toBe(0);
    unmount();
  });

  it("stops waiting and leaves no listener or read behind when it is dropped", async () => {
    h.awake = false;
    const { registry, resources } = setup();
    const unmount = registry.mount(resources.view(agentId, file));
    await vi.waitFor(() => expect(h.listeners.size).toBe(1));
    unmount();
    registry.dispose();
    await vi.waitFor(() => expect(h.listeners.size).toBe(0));
    h.awake = true;
    gate.userAction(agentId);
    await Promise.resolve();
    expect(h.reads).toEqual([]);
  });

  it("frees a read a grace period after the last view lets go", async () => {
    const { registry, resources } = setup();
    const atom = resources.view(agentId, file, "rev-1");
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    vi.useFakeTimers();
    unmount();
    registry.dispose();
    expect(h.freed).toEqual([]);
    vi.advanceTimersByTime(60_000);
    expect(h.freed).toEqual(["mem://1"]);
  });

  it("does not keep a failed read: the next view reads again", async () => {
    h.failure = new PaddockError({ status: 404, code: "not_found", message: "gone" });
    const { registry, resources } = setup();
    const atom = resources.view(agentId, file);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isFailure(registry.get(atom))).toBe(true));
    const failed = registry.get(atom);
    expect(AsyncResult.isFailure(failed) && String(failed.cause)).toContain(
      "This file is no longer there.",
    );
    unmount();
    registry.dispose();
    h.failure = null;
    const next = AtomRegistry.make();
    const unmountNext = next.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(next.get(atom))).toBe(true));
    expect(h.reads).toHaveLength(2);
    unmountNext();
  });

  it("reads as checking, not asleep, until it knows the sandbox sleeps", async () => {
    h.awake = false;
    const { registry, resources } = setup();
    const atom = resources.view(agentId, image);
    const unmount = registry.mount(atom);
    const checking = registry.get(atom);
    expect(AsyncResult.isInitial(checking) && checking.waiting).toBe(true);
    await vi.waitFor(() => expect(h.listeners.size).toBe(1));
    const asleep = registry.get(atom);
    expect(AsyncResult.isInitial(asleep) && !asleep.waiting).toBe(true);
    unmount();
  });

  it("recovers a failed view when the same attachment is opened", async () => {
    h.failure = new Error("offline");
    const { registry, resources } = setup();
    const atom = resources.view(agentId, image);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isFailure(registry.get(atom))).toBe(true));
    h.failure = null;
    const lease = await resources.open(agentId, image);
    expect(registry.get(atom)).toMatchObject({ _tag: "Success", value: { url: lease.url } });
    lease.release();
    unmount();
  });

  it("re-reads without waking the sandbox when asked not to", async () => {
    h.failure = new Error("offline");
    const { registry, resources } = setup();
    const atom = resources.view(agentId, file);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isFailure(registry.get(atom))).toBe(true));
    h.failure = null;
    h.awake = false;
    await resources.retry(agentId, file, { wake: false });
    await vi.waitFor(() => expect(h.listeners.size).toBe(1));
    expect(h.userActions).toBe(0);
    h.awake = true;
    for (const listener of Array.from(h.listeners)) listener();
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    expect(h.userActions).toBe(0);
    unmount();
  });

  it("keeps an evicted URL for the holders that still use it", async () => {
    const { registry, resources } = setup();
    const atom = resources.view(agentId, file);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    const lease = await resources.open(agentId, file, { wake: false });
    expect(lease.url).toBe("mem://1");
    await resources.retry(agentId, file, { evict: true });
    await vi.waitFor(() =>
      expect(registry.get(atom)).toMatchObject({ _tag: "Success", value: { url: "mem://2" } }),
    );
    expect(h.freed).toEqual([]);
    vi.useFakeTimers();
    lease.release();
    unmount();
    registry.dispose();
    vi.advanceTimersByTime(60_000);
    expect(h.freed.toSorted()).toEqual(["mem://1", "mem://2"]);
  });

  it("keeps an image attachment by its type when its name has no image extension", async () => {
    const { registry, resources } = setup();
    const atom = resources.view(agentId, { ...image, fileName: "shot", mimeType: "image/png" });
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    expect(h.kept.size).toBe(1);
    expect(h.written).toEqual([{ name: "shot", mimeType: "image/png", bytes: [1, 2, 3] }]);
    unmount();
  });

  it("starts a waiting or failed view over when the user retries", async () => {
    h.awake = false;
    const { registry, resources } = setup();
    const atom = resources.view(agentId, file);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(h.listeners.size).toBe(1));
    await resources.retry(agentId, file);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    expect(h.userActions).toBe(1);
    unmount();
  });
});

describe("open", () => {
  it("reads a workspace file afresh for every open, so a changed file opens with its new bytes", async () => {
    const { resources } = setup();
    const first = await resources.open(agentId, file);
    h.file = new Uint8Array([9, 9]);
    const second = await resources.open(agentId, file);
    expect(second.url).not.toBe(first.url);
    expect(h.written.map((entry) => entry.bytes)).toEqual([
      [1, 2, 3],
      [9, 9],
    ]);
    expect(h.userActions).toBe(2);
    first.release();
    second.release();
  });

  it("shares an attachment's one read between views and opens, named and typed by its file name", async () => {
    const { registry, resources } = setup();
    const atom = resources.view(agentId, { ...image, mimeType: "image/jpeg" });
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    const lease = await resources.open(agentId, image);
    expect(h.attachmentReads).toEqual([{ sessionId: "ses_1", messageId: "itm-7" }]);
    expect(h.written).toEqual([{ name: "shot.png", mimeType: "image/png", bytes: [1, 2, 3] }]);
    lease.release();
    lease.release();
    unmount();
  });

  it("stops the read and lets go when the caller aborts", async () => {
    const { resources } = setup();
    h.pendingRead = Promise.withResolvers();
    const request = new AbortController();
    const pending = resources.open(agentId, file, { signal: request.signal });
    await vi.waitFor(() => expect(h.reads).toHaveLength(1));
    request.abort(new Error("closed"));
    await expect(pending).rejects.toThrow("closed");
    h.pendingRead.resolve();
    await Promise.resolve();
    expect(h.written).toEqual([]);
  });

  it("without wake waits like a view and never counts as the user's action", async () => {
    h.awake = false;
    const { registry, resources } = setup();
    const atom = resources.view(agentId, file);
    const unmount = registry.mount(atom);
    const pending = resources.open(agentId, file, { wake: false });
    await vi.waitFor(() => expect(h.listeners.size).toBe(1));
    expect(h.userActions).toBe(0);
    h.awake = true;
    for (const listener of Array.from(h.listeners)) listener();
    const lease = await pending;
    expect(h.reads).toHaveLength(1);
    lease.release();
    unmount();
  });

  it("names the failure in the user's words", async () => {
    const { resources } = setup();
    h.file = new Uint8Array(16);
    await expect(resources.open(agentId, file)).rejects.toThrow("This file is too large to open.");
    h.file = new Uint8Array(1);
    h.failure = new PaddockError({ status: 403, code: "forbidden", message: "raw sdk text" });
    await expect(resources.open(agentId, file)).rejects.toThrow(
      "You don't have access to this file.",
    );
    h.failure = new Error("socket hang up");
    await expect(resources.open(agentId, file)).rejects.toThrow(
      "The file could not be loaded. Try again.",
    );
  });
});

describe("createPaddockResourceOpener", () => {
  it("holds one lease: a newer open supersedes and releases the last, and dispose stops the rest", async () => {
    const { resources } = setup();
    const opener = createPaddockResourceOpener(resources);
    h.pendingRead = Promise.withResolvers();
    const first = opener.open(agentId, file);
    await vi.waitFor(() => expect(h.reads).toHaveLength(1));
    const pendingRead = h.pendingRead;
    h.pendingRead = null;
    const second = opener.open(agentId, file);
    pendingRead.resolve();
    await expect(first).resolves.toBeNull();
    const url = await second;
    expect(url).toMatch(/^mem:\/\//);

    vi.useFakeTimers();
    opener.dispose();
    vi.advanceTimersByTime(60_000);
    expect(h.freed).toEqual([url]);
  });
});

describe("toolOutputImageUrls", () => {
  it("builds each tool image's URL once and skips oversized data", () => {
    const item = {
      type: "dynamic_tool",
      output: {
        content: [
          { type: "image", mimeType: "image/png", data: "AAAA" },
          {
            type: "image",
            mimeType: "image/png",
            data: "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4),
          },
        ],
      },
    } as never;
    const urls = toolOutputImageUrls(item);
    expect(urls).toEqual([{ index: 0, url: "data:image/png;base64,AAAA", mimeType: "image/png" }]);
    expect(toolOutputImageUrls(item)).toBe(urls);
  });
});
