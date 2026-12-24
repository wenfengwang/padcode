import type { AgentScope } from "../agents/directory.ts";
import { PaddockError, type PaddockClient } from "@paddockai/client";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { mFallback } from "gt-i18n";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { classifyMarkdownImageSource } from "../markdownImages.ts";
import {
  createPaddockResourceOpener,
  createPaddockResourceUrls,
  isGitHubMediaResource,
  isPaddockResource,
  openActionUrl,
  type PaddockResourceGate,
  STREAMED,
  type PaddockResourceSigner,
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
  signedFiles: Array<{ readonly agentId: string; readonly path: string }>;
  signedMedia: Array<{ readonly url: string; readonly repository?: string }>;
  expiresAt: number;
  signFailures: number;
  expiry: string | null;
}

let h: Harness;

function served(range: { start: number; end: number }) {
  const end = Math.min(range.end, h.file.length - 1);
  return {
    data: h.file.slice(range.start, end + 1),
    size: h.file.length,
    range: { start: range.start, end },
  };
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

const WAKE_FAILED = new Error("the sandbox did not wake");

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
  reportFailure: (_environmentId, cause) => {
    if (cause !== WAKE_FAILED) return false;
    h.awake = false;
    return true;
  },
  status: () => ({ state: h.awake ? "awake" : "asleep" }),
};

let minted = 0;
async function collect(chunks: AsyncIterable<Uint8Array>) {
  const bytes: number[] = [];
  for await (const chunk of chunks) bytes.push(...chunk);
  return bytes;
}

const signer: PaddockResourceSigner = {
  file: async (agentId, request) => {
    h.signedFiles.push({ agentId, ...request });
    if (h.signFailures > 0) {
      h.signFailures -= 1;
      throw new Error("the API is down");
    }
    return {
      url: `https://api.test/paddock/files/t${h.signedFiles.length}${request.path}`,
      expiresAt: h.expiry ?? DateTime.formatIso(DateTime.makeUnsafe(h.expiresAt)),
    };
  },
  gitHubMedia: async (request) => {
    h.signedMedia.push(request);
    return {
      url: `https://api.test/github/media/t${h.signedMedia.length}`,
      expiresAt: DateTime.formatIso(DateTime.makeUnsafe(h.expiresAt)),
    };
  },
};

function setup(
  options: {
    readonly signer?: PaddockResourceSigner | null;
    readonly scope?: Atom.Atom<AgentScope | null>;
  } = {},
) {
  const registry = AtomRegistry.make();
  const scope = options.scope;
  const resources = createPaddockResourceUrls({
    paddock: () => client,
    ...(scope === undefined ? {} : { access: { registry, agentScopeAtom: () => scope } }),
    gate,
    ...(options.signer === null ? {} : { signer: options.signer ?? signer }),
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
    },
    maxBytes: 8,
    m: mFallback,
  });
  return { registry, resources };
}

const file = { _tag: "draft-workspace-file" as const, cwd: "/w", path: "notes.txt" };
const image = {
  _tag: "attachment" as const,
  attachmentId: "itm-7-0",
  threadId: thread,
  fileName: "shot.png",
  mimeType: "image/png",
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
    signedFiles: [],
    signedMedia: [],
    expiresAt: Date.UTC(2030, 0, 1),
    signFailures: 0,
    expiry: null,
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
    expect(
      isPaddockResource({ _tag: "attachment", attachmentId: "itm-1-0", threadId: thread }),
    ).toBe(false);
    expect(isPaddockResource({ _tag: "project-favicon", cwd: "/w" })).toBe(false);
  });
});

describe("view", () => {
  it("keeps the active file until a revalidation settles, not across a change of access", async () => {
    const account = new AbortController();
    const scope = Atom.make<AgentScope | null>({
      environmentId: agentId,
      role: "owner",
      userId: "one",
      sessions: new Set<string>(),
      signal: account.signal,
    });
    const { registry, resources } = setup({ scope });
    const view = (revision: string) => resources.view(agentId, file, { revalidate: revision });
    const first = view("one");
    const unmount = registry.mount(first);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(first))).toBe(true));
    const shown = AsyncResult.getOrThrow(registry.get(first));
    const next = view("two");
    h.pendingRead = Promise.withResolvers<void>();
    registry.mount(next);
    unmount();
    await vi.waitFor(() => expect(h.reads).toHaveLength(2));
    expect(AsyncResult.getOrElse(registry.get(next), () => null)).toEqual(shown);
    expect(h.freed).toEqual([]);
    account.abort();
    registry.set(scope, null);
    expect(AsyncResult.isSuccess(registry.get(next))).toBe(false);
    expect(h.freed).toEqual([shown.url]);
    registry.set(scope, {
      environmentId: agentId,
      role: "owner",
      userId: "two",
      sessions: new Set<string>(),
      signal: new AbortController().signal,
    });
    expect(AsyncResult.isInitial(registry.get(next))).toBe(true);
    h.file = new Uint8Array([4, 5, 6]);
    h.pendingRead.resolve();
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(next))).toBe(true));
    const replacement = AsyncResult.getOrThrow(registry.get(next));
    expect(replacement.url).not.toBe(shown.url);
    expect(h.written.map(({ bytes }) => bytes)).toEqual([
      [1, 2, 3],
      [4, 5, 6],
    ]);
    registry.dispose();
    expect(h.freed).toEqual([shown.url, replacement.url]);
  });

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

  it("opens a kept attachment while asleep without acting for the user or starting other views", async () => {
    const first = setup();
    (await first.resources.open(agentId, image)).release();
    expect(h.kept.size).toBe(1);
    h.awake = false;
    h.userActions = 0;
    h.attachmentReads = [];
    const { registry, resources } = setup();
    const waiting = registry.mount(resources.view(agentId, file));
    await vi.waitFor(() => expect(h.listeners.size).toBe(1));
    const lease = await resources.open(agentId, image);
    expect(lease.url).toMatch(/^kept:\/\//);
    expect(h.userActions).toBe(0);
    expect(h.attachmentReads).toEqual([]);
    expect(h.reads).toEqual([]);
    lease.release();
    waiting();
  });

  it("re-reads without waking the sandbox when asked not to", async () => {
    h.failure = new Error("offline");
    const { registry, resources } = setup();
    const atom = resources.view(agentId, file);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isFailure(registry.get(atom))).toBe(true));
    h.failure = null;
    h.awake = false;
    resources.retry(agentId, file, { wake: false });
    await vi.waitFor(() => expect(h.listeners.size).toBe(1));
    expect(h.userActions).toBe(0);
    h.awake = true;
    for (const listener of Array.from(h.listeners)) listener();
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    expect(h.userActions).toBe(0);
    unmount();
  });

  it("reads a shown file again on retry, freeing the old one once its last lease lets go", async () => {
    const { registry, resources } = setup();
    const atom = resources.view(agentId, file);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    const lease = await resources.open(agentId, file, { wake: false });
    expect(lease.url).toBe("mem://1");
    resources.retry(agentId, file);
    await vi.waitFor(() =>
      expect(registry.get(atom)).toMatchObject({ _tag: "Success", value: { url: "mem://2" } }),
    );
    expect(h.reads).toHaveLength(2);
    expect(h.freed).toEqual([]);
    lease.release();
    expect(h.freed).toEqual(["mem://1"]);
    vi.useFakeTimers();
    unmount();
    registry.dispose();
    vi.advanceTimersByTime(60_000);
    expect(h.freed).toEqual(["mem://1", "mem://2"]);
  });

  it("forgets a request's wake once it settles: after a failed wake a quiet re-read waits", async () => {
    const { registry, resources } = setup();
    const atom = resources.view(agentId, file);
    const unmount = registry.mount(atom);
    h.pendingRead = Promise.withResolvers();
    await vi.waitFor(() => expect(h.reads).toHaveLength(1));
    resources.retry(agentId, file);
    h.failure = WAKE_FAILED;
    h.pendingRead.resolve();
    h.pendingRead = null;
    await vi.waitFor(() => expect(AsyncResult.isFailure(registry.get(atom))).toBe(true));
    h.failure = null;
    resources.retry(agentId, file, { wake: false });
    await vi.waitFor(() => expect(h.listeners.size).toBe(1));
    expect(h.userActions).toBe(0);
    expect(h.reads).toHaveLength(1);
    gate.userAction(agentId);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    unmount();
  });

  it("shares one kept read between callers of one attachment whatever type they pass", async () => {
    const { registry, resources } = setup();
    const typed = { ...image, fileName: "shot" };
    const bare = { ...typed, mimeType: "application/octet-stream" };
    const atoms = [resources.view(agentId, typed)];
    const unmounts = [registry.mount(atoms[0]!)];
    atoms.push(resources.view(agentId, bare));
    unmounts.push(registry.mount(atoms[1]!));
    await vi.waitFor(() =>
      expect(atoms.every((atom) => AsyncResult.isSuccess(registry.get(atom)))).toBe(true),
    );
    expect(h.attachmentReads).toHaveLength(1);
    expect(h.kept.size).toBe(1);
    expect(h.written).toEqual([{ name: "shot", mimeType: "image/png", bytes: [1, 2, 3] }]);
    for (const unmount of unmounts) unmount();
  });

  it("keeps only the images the timeline shows as images, not an SVG it shows as a file", async () => {
    const { registry, resources } = setup();
    const svg = {
      ...image,
      attachmentId: "itm-9-0",
      fileName: "chart.svg",
      mimeType: "image/svg+xml",
    };
    const atom = resources.view(agentId, svg);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    expect(h.kept.size).toBe(0);
    expect(h.written).toEqual([{ name: "chart.svg", mimeType: "image/svg+xml", bytes: [1, 2, 3] }]);
    unmount();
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
    resources.retry(agentId, file);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    expect(h.userActions).toBe(1);
    unmount();
  });
});

describe("open", () => {
  it.each(["doc.pdf", "image.png"])(
    "reads the same revision of a Markdown ./%s and its file-tree path only once",
    async (name) => {
      const { resources } = setup();
      const source = classifyMarkdownImageSource(`./${name}`, "/work");
      if (source._tag !== "WorkspaceFile") throw new Error("expected a workspace file");
      const request = { wake: false, revision: "1" };
      const link = await resources.open(
        agentId,
        { _tag: "media-file", threadId: thread, path: source.path },
        request,
      );
      const tree = await resources.open(agentId, { ...file, cwd: "/work", path: name }, request);
      expect(h.reads).toEqual([{ path: `/work/${name}`, start: 0 }]);
      expect(link.url).toBe(tree.url);
      link.release();
      tree.release();
    },
  );

  it("drops only dot directories from resolved sandbox paths", () => {
    const { resources } = setup();
    for (const [cwd, path, expected] of [
      [".", "doc.pdf", "doc.pdf"],
      ["/w/.", "docs/././.图 #?%2E.png", "/w/docs/.图 #?%2E.png"],
      ["/w", "/w/./%2E/./doc.pdf", "/w/%2E/doc.pdf"],
      ["/w", "/w/../doc.pdf", "/w/../doc.pdf"],
      [".//w", "doc.pdf", ".//w/doc.pdf"],
      ["/w", "/w/.", "/w/."],
      ["/w", "/./", "/./"],
      ["C:/work/.", "doc.pdf", "C:/work/./doc.pdf"],
      ["//host/share/.", "doc.pdf", "//host/share/./doc.pdf"],
    ] as const) {
      expect(resources.filePath(agentId, { ...file, cwd, path })).toBe(expected);
    }
  });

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

  it("shares an attachment's one read between views and opens, named by its file name", async () => {
    const { registry, resources } = setup();
    const atom = resources.view(agentId, image);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    const lease = await resources.open(agentId, image);
    expect(h.attachmentReads).toEqual([{ sessionId: "ses_1", messageId: "itm-7" }]);
    expect(h.written).toEqual([{ name: "shot.png", mimeType: "image/png", bytes: [1, 2, 3] }]);
    lease.release();
    lease.release();
    unmount();
  });

  it("serves bytes as the type their viewer was chosen by, whatever the name says", async () => {
    const { resources } = setup();
    for (const [fileName, mimeType] of [
      ["cat.svg", "image/png"],
      ["notes.html", "application/pdf"],
      ["page.html", "application/octet-stream"],
    ] as const) {
      const lease = await resources.open(agentId, {
        ...image,
        attachmentId: `itm-${fileName}-0`,
        fileName,
        mimeType,
      });
      lease.release();
    }
    expect(h.written.map(({ name, mimeType }) => [name, mimeType])).toEqual([
      ["cat.svg", "image/png"],
      ["notes.html", "application/pdf"],
      ["page.html", "text/html"],
    ]);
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

  it("without wake reads a file at its revision, so a changed file opens with its new bytes", async () => {
    const { resources } = setup();
    const first = await resources.open(agentId, file, { wake: false, revision: "1" });
    h.file = new Uint8Array([9, 9]);
    const second = await resources.open(agentId, file, { wake: false, revision: "2" });
    expect(second.url).not.toBe(first.url);
    expect(h.written.map((entry) => entry.bytes)).toEqual([
      [1, 2, 3],
      [9, 9],
    ]);
    expect(h.userActions).toBe(0);
    first.release();
    second.release();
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

describe("signed URLs", () => {
  const page = { _tag: "draft-workspace-file" as const, cwd: "/w/app", path: "report/index.html" };
  const media = {
    _tag: "github-media" as const,
    cwd: "/w/app",
    url: "https://github.com/user-attachments/assets/abc",
    repository: "acme/app",
  };

  it("signs an agent file once the sandbox is awake, holding the URL instead of bytes", async () => {
    h.awake = false;
    const { registry, resources } = setup();
    const atom = resources.view(agentId, page, "rev-1", STREAMED);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(h.listeners.size).toBe(1));
    expect(h.signedFiles).toEqual([]);
    expect(h.userActions).toBe(0);

    h.awake = true;
    for (const listener of Array.from(h.listeners)) listener();
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    expect(AsyncResult.getOrElse(registry.get(atom), () => null)).toMatchObject({
      url: "https://api.test/paddock/files/t1/w/app/report/index.html",
      expiresAt: h.expiresAt,
    });
    expect(h.signedFiles).toEqual([{ agentId, path: "/w/app/report/index.html" }]);
    expect(h.reads).toEqual([]);
    expect(h.written).toEqual([]);

    vi.useFakeTimers();
    unmount();
    registry.dispose();
    vi.advanceTimersByTime(60_000);
    expect(h.freed).toEqual([]);
  });

  it("keys a signed file by its path and revision, apart from its bytes", async () => {
    const { registry, resources } = setup();
    const atoms = [
      resources.view(agentId, { ...page, path: "report/././index.html" }, "rev-1", STREAMED),
      resources.view(agentId, page, "rev-1", STREAMED),
      resources.view(agentId, page, "rev-2", STREAMED),
      resources.view(agentId, page, "rev-1"),
    ];
    const unmounts = atoms.map((atom) => registry.mount(atom));
    await vi.waitFor(() =>
      expect(atoms.every((atom) => AsyncResult.isSuccess(registry.get(atom)))).toBe(true),
    );
    expect(h.signedFiles).toEqual([
      { agentId, path: "/w/app/report/index.html" },
      { agentId, path: "/w/app/report/index.html" },
    ]);
    expect(h.reads).toHaveLength(1);
    for (const unmount of unmounts) unmount();
  });

  it("signs a held URL again before it expires, and stops once it is let go", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(Date.UTC(2030, 0, 1, 0, 0));
    h.expiresAt = Date.UTC(2030, 0, 1, 1, 0);
    const { registry, resources } = setup();
    const atom = resources.view(agentId, page, null, STREAMED);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    expect(h.signedFiles).toHaveLength(1);

    h.expiresAt = Date.UTC(2030, 0, 1, 2, 0);
    await vi.advanceTimersByTimeAsync(54 * 60_000);
    expect(h.signedFiles).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.signedFiles).toHaveLength(2);
    expect(AsyncResult.getOrElse(registry.get(atom), () => null)).toMatchObject({
      url: "https://api.test/paddock/files/t2/w/app/report/index.html",
      expiresAt: h.expiresAt,
    });

    unmount();
    registry.dispose();
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect(h.signedFiles).toHaveLength(2);
  });

  it("renews a shown URL only once the sandbox is awake, never waking it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(Date.UTC(2030, 0, 1, 0, 0));
    h.expiresAt = Date.UTC(2030, 0, 1, 1, 0);
    const { registry, resources } = setup();
    const atom = resources.view(agentId, page, null, STREAMED);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    h.awake = false;
    await vi.advanceTimersByTimeAsync(56 * 60_000);
    expect(h.signedFiles).toHaveLength(1);
    expect(h.userActions).toBe(0);
    expect(AsyncResult.getOrElse(registry.get(atom), () => null)).toMatchObject({
      url: "https://api.test/paddock/files/t1/w/app/report/index.html",
    });
    h.awake = true;
    for (const listener of Array.from(h.listeners)) listener();
    await vi.waitFor(() => expect(h.signedFiles).toHaveLength(2));
    expect(h.userActions).toBe(0);
    unmount();
  });

  it("keeps a shown URL through a failed renewal and tries again before it expires", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(Date.UTC(2030, 0, 1, 0, 0));
    h.expiresAt = Date.UTC(2030, 0, 1, 1, 0);
    const { registry, resources } = setup();
    const atom = resources.view(agentId, page, null, STREAMED);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    h.signFailures = 1;
    await vi.advanceTimersByTimeAsync(55 * 60_000);
    expect(h.signedFiles).toHaveLength(2);
    expect(AsyncResult.getOrElse(registry.get(atom), () => null)).toMatchObject({
      url: "https://api.test/paddock/files/t1/w/app/report/index.html",
    });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(AsyncResult.getOrElse(registry.get(atom), () => null)).toMatchObject({
      url: "https://api.test/paddock/files/t3/w/app/report/index.html",
    });
    unmount();
  });

  it("renews no lease, and fails a signed URL that names no expiry", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    vi.setSystemTime(Date.UTC(2030, 0, 1, 0, 0));
    h.expiresAt = Date.UTC(2030, 0, 1, 1, 0);
    const { registry, resources } = setup();
    const lease = await resources.open(agentId, page, { signing: STREAMED });
    await vi.advanceTimersByTimeAsync(3 * 60 * 60_000);
    expect(h.signedFiles).toHaveLength(1);
    lease.release();

    h.expiry = "not a time";
    const atom = resources.view(agentId, page, "rev-9", STREAMED);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isFailure(registry.get(atom))).toBe(true));
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(h.signedFiles).toHaveLength(2);
    unmount();
  });

  it("signs GitHub media at once while the sandbox sleeps, and again on retry without waking it", async () => {
    h.awake = false;
    expect(isGitHubMediaResource(media)).toBe(true);
    expect(isPaddockResource(media)).toBe(false);
    const { registry, resources } = setup();
    const atom = resources.view(agentId, media);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    expect(h.signedMedia).toEqual([
      { url: "https://github.com/user-attachments/assets/abc", repository: "acme/app" },
    ]);
    expect(h.listeners.size).toBe(0);
    expect(h.userActions).toBe(0);

    resources.retry(agentId, media);
    await vi.waitFor(() =>
      expect(AsyncResult.getOrElse(registry.get(atom), () => null)).toMatchObject({
        url: "https://api.test/github/media/t2",
      }),
    );
    expect(h.userActions).toBe(0);
    unmount();
  });

  it("signs a fresh URL for each open, as the user's action", async () => {
    h.awake = false;
    const { resources } = setup();
    const first = await resources.open(agentId, page, { signing: STREAMED });
    const second = await resources.open(agentId, page, { signing: STREAMED });
    expect([first.url, second.url]).toEqual([
      "https://api.test/paddock/files/t1/w/app/report/index.html",
      "https://api.test/paddock/files/t2/w/app/report/index.html",
    ]);
    expect(h.userActions).toBe(2);
    expect(h.reads).toEqual([]);
    first.release();
    second.release();
  });

  it("signs a shown file again when the user retries it", async () => {
    const { registry, resources } = setup();
    const atom = resources.view(agentId, page, "rev-1", STREAMED);
    const unmount = registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(atom))).toBe(true));
    resources.retry(agentId, page, { revision: "rev-1", signing: STREAMED });
    await vi.waitFor(() => expect(h.signedFiles).toHaveLength(2));
    await vi.waitFor(() =>
      expect(AsyncResult.getOrElse(registry.get(atom), () => null)).toMatchObject({
        url: "https://api.test/paddock/files/t2/w/app/report/index.html",
      }),
    );
    unmount();
  });

  it("passes the signing through a component's opener", async () => {
    const { resources } = setup();
    const opener = createPaddockResourceOpener(resources);
    await expect(opener.open(agentId, page, STREAMED)).resolves.toBe(
      "https://api.test/paddock/files/t1/w/app/report/index.html",
    );
    opener.dispose();
  });

  it("without a signer reads a signed request's bytes, and GitHub media fails", async () => {
    const { registry, resources } = setup({ signer: null });
    const fileAtom = resources.view(agentId, page, null, STREAMED);
    const mediaAtom = resources.view(agentId, media);
    const unmountFile = registry.mount(fileAtom);
    const unmountMedia = registry.mount(mediaAtom);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(fileAtom))).toBe(true));
    await vi.waitFor(() => expect(AsyncResult.isFailure(registry.get(mediaAtom))).toBe(true));
    expect(h.reads).toHaveLength(1);
    expect(h.signedFiles).toEqual([]);
    unmountFile();
    unmountMedia();
  });
});

describe("openActionUrl", () => {
  const opened = (
    canReadAgentFiles: boolean,
    resource: Parameters<typeof openActionUrl>[0]["resource"],
  ) => {
    const opener = { open: vi.fn(async () => "opened") };
    const mintServerUrl = vi.fn(async () => "minted");
    return {
      opener,
      mintServerUrl,
      url: openActionUrl({
        environmentId: agentId,
        resource,
        signing: STREAMED,
        canReadAgentFiles,
        opener,
        mintServerUrl,
      }),
    };
  };

  it("opens an agent's file only while its files can be read, and its attachments always", async () => {
    const denied = opened(false, file);
    await expect(denied.url).resolves.toBeNull();
    expect(denied.opener.open).not.toHaveBeenCalled();
    expect(denied.mintServerUrl).not.toHaveBeenCalled();

    const allowed = opened(true, file);
    await expect(allowed.url).resolves.toBe("opened");
    expect(allowed.opener.open).toHaveBeenCalledWith(agentId, file, STREAMED);

    const attachment = opened(false, image);
    await expect(attachment.url).resolves.toBe("opened");
  });

  it("opens GitHub media through the table and mints a URL for anything else", async () => {
    const media = { _tag: "github-media" as const, cwd: "/w", url: "https://github.com/a.png" };
    const github = opened(false, media);
    await expect(github.url).resolves.toBe("opened");
    expect(github.opener.open).toHaveBeenCalledWith(agentId, media);

    const host = opened(true, {
      _tag: "native-app-icon",
      app: { _tag: "app-path", path: "/A.app" },
    });
    await expect(host.url).resolves.toBe("minted");
    expect(host.opener.open).not.toHaveBeenCalled();
  });
});

it("revokes live URLs and pending opens and never reuses another account's kept image", async () => {
  const access = (userId: string) => ({
    userId,
    role: "member" as const,
    environmentId: agentId,
    sessions: new Set(["ses_1"]),
    controller: new AbortController(),
  });
  const one = access("one");
  const scope = Atom.make<AgentScope | null>({ ...one, signal: one.controller.signal });
  const { registry, resources } = setup({ scope });
  const view = resources.view(agentId, file, null, STREAMED);
  registry.mount(view);
  const held = await resources.open(agentId, image);
  expect(AsyncResult.isSuccess(registry.get(view))).toBe(true);
  h.pendingRead = Promise.withResolvers<void>();
  const late = resources.open(agentId, file);
  one.controller.abort();
  registry.set(scope, null);
  h.pendingRead.resolve();
  await expect(late).rejects.toThrow();
  await expect(resources.open(agentId, image)).rejects.toThrow();
  expect(AsyncResult.isSuccess(registry.get(view))).toBe(false);
  const two = access("two");
  registry.set(scope, { ...two, signal: two.controller.signal });
  const reopened = await resources.open(agentId, image);
  expect(reopened.url).not.toBe(held.url);
  expect(h.attachmentReads).toHaveLength(2);
  expect(h.signedFiles).toHaveLength(2);
  held.release();
  reopened.release();
  registry.dispose();
});
