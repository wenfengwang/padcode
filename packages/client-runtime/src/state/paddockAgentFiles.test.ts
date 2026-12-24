import type { AgentScope } from "../agents/directory.ts";
import {
  type FileWatch,
  type FileWatchEvent,
  PaddockError,
  type PaddockClient,
} from "@paddockai/client";
import { EnvironmentId, ProjectListEntriesError } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { agentRepositoryFolders, createPaddockAgentFileAtoms } from "./paddockAgentFiles.ts";
import { createPaddockSandboxActivity } from "./paddockSandbox.ts";

const agentId = EnvironmentId.make("agt_1");
const workspace = "/home/user/workspace";

function fakeClient(
  state: string,
  file: Uint8Array | null,
  onGet: () => void = () => undefined,
  scope?: Atom.Atom<AgentScope | null>,
) {
  const calls: string[] = [];
  const client = {
    agent: (id: string) => {
      expect(id).toBe(agentId);
      return {
        get: async () => {
          calls.push("get");
          onGet();
          return { sandbox: { state } };
        },
        files: {
          read: async (path: string) => {
            calls.push(`read ${path}`);
            if (file === null)
              throw new PaddockError({ status: 404, code: "not_found", message: "no file" });
            return { data: file, size: file.byteLength, range: null };
          },
        },
      };
    },
  } as unknown as PaddockClient;
  const atoms = createPaddockAgentFileAtoms(
    () => client,
    async () => {
      throw new Error("no exec");
    },
    createPaddockSandboxActivity({
      readAgents: async () => [{ ...(await client.agent(agentId).get()), id: agentId }],
    }),
    scope ? () => scope : undefined,
  );
  return { atoms, calls };
}

const t3Json = { cwd: workspace, relativePath: "t3.json", allowMissing: true };

async function settle(atom: Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>) {
  const registry = AtomRegistry.make();
  const unmount = registry.mount(atom);
  return { registry, unmount };
}

function fileWatch() {
  let next = Promise.withResolvers<IteratorResult<FileWatchEvent>>();
  const watch: FileWatch = {
    close: vi.fn(() => next.resolve({ done: true, value: undefined })),
    [Symbol.asyncIterator]: () => ({ next: () => next.promise }),
  };
  return {
    watch,
    send: async (event: FileWatchEvent) => {
      const pending = next;
      next = Promise.withResolvers<IteratorResult<FileWatchEvent>>();
      pending.resolve({ done: false, value: event });
      await pending.promise;
    },
  };
}

it("shares a directory watch but invalidates only the affected paths, including move destinations and gaps", async () => {
  const feeds = new Map<string, ReturnType<typeof fileWatch>>();
  const watch = vi.fn(({ path }: { path: string }) => {
    const feed = fileWatch();
    feeds.set(path, feed);
    return feed.watch;
  });
  const { filesRevisionAtom } = createPaddockAgentFileAtoms(
    () => ({ agent: () => ({ files: { watch } }) }) as unknown as PaddockClient,
    async () => {
      throw new Error("no exec");
    },
    createPaddockSandboxActivity({ readAgents: async () => [] }),
  );
  const registry = AtomRegistry.make();
  const root = filesRevisionAtom(agentId, workspace);
  const doc = filesRevisionAtom(agentId, workspace, "./docs/report.pdf");
  const source = filesRevisionAtom(agentId, workspace, "docs/file.txt");
  const change = (path: string): FileWatchEvent => ({
    kind: "change",
    change: "modified",
    path,
    to: null,
  });
  const sync: FileWatchEvent = { kind: "resync" };
  vi.useFakeTimers();
  try {
    for (const atom of [root, doc, source]) registry.mount(atom);
    expect(watch).toHaveBeenCalledTimes(1);
    const feed = feeds.get(workspace)!;
    const opened = registry.get(doc);
    const text = registry.get(source);
    await feed.send(sync);
    await feed.send(change(`${workspace}/elsewhere/report.pdf`));
    await feed.send(change(`${workspace}/docs/report.pdf.tmp`));
    await vi.advanceTimersByTimeAsync(250);
    expect(registry.get(root)).not.toBeNull();
    expect(registry.get(doc)).toBe(opened);
    expect(registry.get(source)).toBe(text);

    await feed.send({
      kind: "change",
      change: "moved",
      path: `${workspace}/.git/tmp`,
      to: `${workspace}/docs/report.pdf`,
    });
    await feed.send(change(`${workspace}/log`));
    await vi.advanceTimersByTimeAsync(250);
    const replaced = registry.get(doc);
    expect(replaced).not.toBe(opened);
    expect(registry.get(source)).toBe(text);
    await feed.send({
      kind: "change",
      change: "moved",
      path: `${workspace}/docs`,
      to: `${workspace}/old`,
    });
    await vi.advanceTimersByTimeAsync(250);
    expect(registry.get(doc)).not.toBe(replaced);
    expect(registry.get(source)).not.toBe(text);

    const linked = filesRevisionAtom(agentId, workspace, "/mnt/data/a.pdf");
    const sibling = filesRevisionAtom(agentId, workspace, "/mnt/data/b.pdf");
    registry.mount(linked);
    registry.mount(sibling);
    expect(watch).toHaveBeenCalledTimes(2);
    const outside = feeds.get("/mnt/data")!;
    const first = registry.get(linked);
    const other = registry.get(sibling);
    await outside.send(sync);
    await outside.send(change("/mnt/data/a.pdf"));
    await vi.advanceTimersByTimeAsync(250);
    const edited = registry.get(linked);
    expect(edited).not.toBe(first);
    expect(registry.get(sibling)).toBe(other);
    await outside.send(sync);
    await vi.advanceTimersByTimeAsync(250);
    expect(registry.get(linked)).not.toBe(edited);
    expect(registry.get(sibling)).not.toBe(other);
  } finally {
    registry.dispose();
    vi.useRealTimers();
  }
  for (const feed of feeds.values()) expect(feed.watch.close).toHaveBeenCalledOnce();
});

describe("readAgentFileQuery", () => {
  it("hides cached contents when the server leaves the directory", async () => {
    const controller = new AbortController();
    const scope = Atom.make<AgentScope | null>({
      userId: "one",
      role: "member",
      sessions: new Set<string>(),
      environmentId: agentId,
      signal: controller.signal,
    });
    const { atoms } = fakeClient("awake", new TextEncoder().encode("private"), undefined, scope);
    const atom = atoms.readAgentFileQuery({ environmentId: agentId, input: t3Json });
    const { registry } = await settle(atom);
    await expect.poll(() => AsyncResult.isSuccess(registry.get(atom))).toBe(true);
    const optimistic = atoms.optimisticAgentFile({ environmentId: agentId, ...t3Json });
    registry.mount(optimistic);
    registry.set(optimistic, { saved: false, data: AsyncResult.getOrThrow(registry.get(atom)) });
    controller.abort();
    registry.set(scope, null);
    expect(AsyncResult.isSuccess(registry.get(atom))).toBe(false);
    expect(registry.get(optimistic)).toBeNull();
    registry.dispose();
  });

  it("reads an optional config file once the sandbox is awake; a missing one is no config", async () => {
    const { atoms, calls } = fakeClient("awake", null);
    const atom = atoms.readAgentFileQuery({ environmentId: agentId, input: t3Json });
    const { registry, unmount } = await settle(atom);
    await expect.poll(() => AsyncResult.isSuccess(registry.get(atom))).toBe(true);
    expect(AsyncResult.getOrElse(registry.get(atom), () => null)).toMatchObject({
      exists: false,
      contents: "",
    });
    expect(calls).toEqual(["get", `read ${workspace}/t3.json`]);
    unmount();
  });

  it("does not read an optional config file, or wake the sandbox, while it sleeps or is lost", async () => {
    for (const state of ["sleeping", "lost"]) {
      const { atoms, calls } = fakeClient(state, new TextEncoder().encode("{}"));
      const atom = atoms.readAgentFileQuery({ environmentId: agentId, input: t3Json });
      const { registry, unmount } = await settle(atom);
      await expect.poll(() => calls.length).toBe(1);
      expect(calls).toEqual(["get"]);
      expect(AsyncResult.isInitial(registry.get(atom))).toBe(true);
      unmount();
    }
  });
});

describe("readAgentFile", () => {
  it("reads a file the user opened without asking for the sandbox state", async () => {
    const { atoms, calls } = fakeClient("sleeping", new TextEncoder().encode("hello"));
    const result = await atoms.readAgentFile(
      agentId,
      { cwd: workspace, relativePath: "README.md" },
      new AbortController().signal,
    );
    expect(result).toMatchObject({ exists: true, contents: "hello" });
    expect(calls).toEqual([`read ${workspace}/README.md`]);
  });
});

describe("agentRepositoryFolders", () => {
  it("lists the repositories under a folder from the .git paths found in it", () => {
    expect(
      agentRepositoryFolders(
        "/home/user/workspace/app/",
        "./web/.git\n./libs/core/.git\nfind: ./locked: Permission denied\n./notes.git\n",
      ),
    ).toEqual([
      {
        name: "libs/core",
        path: "/home/user/workspace/app/libs/core",
        state: "git",
        discovered: true,
      },
      { name: "web", path: "/home/user/workspace/app/web", state: "git", discovered: true },
    ]);
    expect(agentRepositoryFolders("/home/user/workspace", "")).toEqual([]);
  });
});

describe("file metadata", () => {
  const listing = [
    { path: `${workspace}/src`, type: "directory", size: 4096, targetType: null },
    { path: `${workspace}/a.md`, type: "file", size: 12, targetType: null },
    { path: `${workspace}/link`, type: "symlink", size: 0, targetType: "directory" },
    { path: `${workspace}/fifo`, type: "other", size: 0, targetType: null },
  ];

  function listingClient(state: string, fail = false) {
    const calls: string[] = [];
    const client = {
      agent: () => ({
        get: async () => {
          calls.push("get");
          return { sandbox: { state } };
        },
        files: {
          list: async function* (params: { readonly path: string; readonly limit: number }) {
            calls.push(`list ${params.path} ${params.limit}`);
            if (fail) throw new Error("sandbox unavailable");
            yield* listing;
          },
        },
      }),
    } as unknown as PaddockClient;
    const atoms = createPaddockAgentFileAtoms(
      () => client,
      async () => {
        throw new Error("no exec");
      },
      createPaddockSandboxActivity({
        readAgents: async () => [{ ...(await client.agent(agentId).get()), id: agentId }],
      }),
    );
    return { atoms, calls };
  }

  it("reads what each path is from one listing of their folder", async () => {
    const { atoms, calls } = listingClient("awake");
    const registry = AtomRegistry.make();
    const read = async (path: string) => {
      const atom = atoms.agentFileMetadata({ environmentId: agentId, input: { path } });
      const unmount = registry.mount(atom);
      await expect.poll(() => AsyncResult.isSuccess(registry.get(atom))).toBe(true);
      const value = AsyncResult.getOrElse(registry.get(atom), () => undefined);
      unmount();
      return value;
    };
    expect(await read(`${workspace}/src/`)).toEqual({ kind: "directory" });
    expect(await read("~/workspace/a.md")).toEqual({ kind: "file", byteLength: 12 });
    expect(await read(`${workspace}/link`)).toEqual({ kind: "directory" });
    expect(await read(`${workspace}/fifo`)).toEqual({ kind: "other" });
    expect(await read(`${workspace}/gone.txt`)).toBeNull();
    expect(await read("/")).toEqual({ kind: "directory" });
    expect(calls).toEqual(["get", `list ${workspace} 200`]);
  });

  it("does not list a folder, or wake the sandbox, while it sleeps", async () => {
    const { atoms, calls } = listingClient("sleeping");
    const atom = atoms.agentFileMetadata({
      environmentId: agentId,
      input: { path: `${workspace}/a.md` },
    });
    const { registry, unmount } = await settle(atom);
    await expect.poll(() => calls.length).toBe(1);
    expect(calls).toEqual(["get"]);
    expect(AsyncResult.isInitial(registry.get(atom))).toBe(true);
    unmount();
  });

  it("reads one path on demand; a missing path is null and a failed listing rejects", async () => {
    const { atoms, calls } = listingClient("sleeping");
    await expect(atoms.readAgentFileMetadata(agentId, `${workspace}/a.md`)).resolves.toEqual({
      kind: "file",
      byteLength: 12,
    });
    await expect(atoms.readAgentFileMetadata(agentId, `${workspace}/b.md`)).resolves.toBeNull();
    expect(calls).toEqual([`list ${workspace} 200`, `list ${workspace} 200`]);
    await expect(
      listingClient("awake", true).atoms.readAgentFileMetadata(agentId, `${workspace}/a.md`),
    ).rejects.toThrow("sandbox unavailable");
  });
});

describe("lookupAgentFileLink", () => {
  function setup(files: string[], failure?: string, partial = false) {
    const listed: string[] = [];
    const searched: string[] = [];
    const client = {
      agent: (id: string) => {
        expect(id).toBe(agentId);
        return {
          files: {
            list: async function* ({ path }: { path: string }) {
              listed.push(path);
              if (path === failure) throw new Error("permission denied");
              for (const file of files) {
                if (file.slice(0, file.lastIndexOf("/")) === path) {
                  yield { path: file, type: "file", size: 1, targetType: null };
                }
              }
            },
          },
        };
      },
    } as unknown as PaddockClient;
    const atoms = createPaddockAgentFileAtoms(
      () => client,
      async (id, request) => {
        expect(id).toBe(agentId);
        searched.push(request.cwd!);
        const stdout = files
          .filter((path) => path.startsWith("/work/"))
          .map((path) => `.${path.slice(5)}\n`)
          .join("");
        return { stdout, stderr: "", exitCode: 0, signal: null, durationMs: 1, truncated: partial };
      },
      createPaddockSandboxActivity({
        readAgents: async () => [{ id: agentId, sandbox: { state: "awake" } }],
      }),
    );
    const registry = AtomRegistry.make();
    const lookup = (path: string, canRead = () => true) =>
      atoms.lookupAgentFileLink(registry, {
        cwd: "/work",
        environmentId: agentId,
        path,
        canRead,
        projects: () => [
          ...["/work/", "/a", "/a/", "/b", "//network/share"].map((workspaceRoot) => ({
            environmentId: agentId,
            workspaceRoot,
          })),
          { environmentId: EnvironmentId.make("other"), workspaceRoot: "/other" },
        ],
      });
    return { listed, searched, lookup };
  }

  it("checks the literal path first, even for a bare name", async () => {
    const { listed, searched, lookup } = setup([
      "/work/BOUNDARY.md",
      "/work/src/BOUNDARY.md",
      "/a/BOUNDARY.md",
    ]);
    expect(await lookup("BOUNDARY.md")).toEqual(["BOUNDARY.md"]);
    expect(listed).toEqual(["/work"]);
    expect(searched).toEqual([]);
  });

  it("only probes the exact path in other known workspaces of this agent", async () => {
    const { listed, searched, lookup } = setup([
      "/a/docs/CUTOVER.md",
      "/b/src/docs/CUTOVER.md",
      "/other/docs/CUTOVER.md",
    ]);
    expect(await lookup("docs/CUTOVER.md")).toEqual(["/a/docs/CUTOVER.md"]);
    expect(listed).toEqual(["/work/docs", "/a/docs", "/b/docs"]);
    expect(searched).toEqual([]);
    expect(await lookup("docs/missing.md")).toEqual([]);
  });

  it("returns all matches instead of silently picking the first file", async () => {
    const { lookup } = setup(["/a/docs/file.md", "/b/docs/file.md"]);
    expect(await lookup("./docs/file.md")).toEqual(["/a/docs/file.md", "/b/docs/file.md"]);
  });

  it("retains bare-name search within the current workspace and exposes ambiguous results", async () => {
    const { listed, searched, lookup } = setup([
      "/work/src/a.ts",
      "/work/lib/a.ts",
      "/a/a.ts",
      "/work/src/B.ts",
    ]);
    expect(await lookup("a.ts")).toEqual(["src/a.ts", "lib/a.ts"]);
    expect(await lookup("b.ts")).toEqual(["src/B.ts"]);
    expect(listed).toEqual(["/work", "/work"]);
    expect(searched).toEqual(["/work"]);
  });

  it("only checks other workspace roots for a missing bare name", async () => {
    const { searched, lookup } = setup(["/a/a.ts", "/b/lib/a.ts"]);
    expect(await lookup("a.ts")).toEqual(["/a/a.ts"]);
    expect(searched).toEqual(["/work"]);
  });

  it("does not infer absence or uniqueness from a failed or incomplete check", async () => {
    const local = setup(["/a/docs/a.ts"], "/work/docs");
    expect(await local.lookup("docs/a.ts")).toBeNull();
    expect(local.listed).toEqual(["/work/docs"]);
    expect(await setup(["/a/docs/a.ts"], "/b/docs").lookup("docs/a.ts")).toBeNull();
    expect(await setup(["/a/a.ts"], undefined, true).lookup("a.ts")).toBeNull();
  });

  it("never widens absolute or escaping paths, or probes without permission", async () => {
    const { listed, searched, lookup } = setup([]);
    for (const path of [
      "/a/file.ts",
      "~/a.ts",
      "../file.ts",
      "a/../../file.ts",
      "//host/x.ts",
      "C:\\a.ts",
    ]) {
      expect(await lookup(path)).toEqual([path]);
    }
    expect(await lookup("docs/a.ts", () => false)).toBeNull();
    expect(listed).toEqual([]);
    expect(searched).toEqual([]);
    let allowed = true;
    const pending = lookup("docs/a.ts", () => allowed);
    allowed = false;
    expect(await pending).toBeNull();
    expect(listed).toEqual(["/work/docs"]);
  });
});

describe("file metadata limits", () => {
  function bigFolderClient(entries: number, missingFolder = false) {
    const pages = { listed: 0 };
    const client = {
      agent: () => ({
        get: async () => ({ sandbox: { state: "awake" } }),
        files: {
          list: async function* ({ path }: { readonly path: string }) {
            if (missingFolder)
              throw new PaddockError({ status: 404, code: "not_found", message: "no folder" });
            for (let index = 0; index < entries; index += 1) {
              pages.listed += 1;
              yield { path: `${path}/f${index}`, type: "file", size: index, targetType: null };
            }
          },
        },
      }),
    } as unknown as PaddockClient;
    const atoms = createPaddockAgentFileAtoms(
      () => client,
      async () => {
        throw new Error("no exec");
      },
      createPaddockSandboxActivity({
        readAgents: async () => [{ ...(await client.agent(agentId).get()), id: agentId }],
      }),
    );
    return { atoms, pages };
  }

  it("reads a path past the listing cap on demand and stops at it", async () => {
    const { atoms, pages } = bigFolderClient(6000);
    await expect(atoms.readAgentFileMetadata(agentId, `${workspace}/f5500`)).resolves.toEqual({
      kind: "file",
      byteLength: 5500,
    });
    expect(pages.listed).toBe(5501);
  });

  it("gives up on demand past the lookup cap instead of paging on", async () => {
    const { atoms, pages } = bigFolderClient(30_000);
    await expect(
      atoms.readAgentFileMetadata(agentId, `${workspace}/not-there`),
    ).rejects.toBeInstanceOf(ProjectListEntriesError);
    expect(pages.listed).toBe(20_000);
  });

  it("does not call a path missing from a capped listing missing", async () => {
    const { atoms } = bigFolderClient(6000);
    const atom = atoms.agentFileMetadata({
      environmentId: agentId,
      input: { path: `${workspace}/f5500` },
    });
    const { registry, unmount } = await settle(atom);
    await expect.poll(() => AsyncResult.isFailure(registry.get(atom))).toBe(true);
    const listed = atoms.agentFileMetadata({
      environmentId: agentId,
      input: { path: `${workspace}/f10` },
    });
    const unmountListed = registry.mount(listed);
    await expect.poll(() => AsyncResult.isSuccess(registry.get(listed))).toBe(true);
    unmountListed();
    unmount();
  });

  it("reads a path in a missing folder as missing", async () => {
    const { atoms } = bigFolderClient(0, true);
    await expect(atoms.readAgentFileMetadata(agentId, `${workspace}/out/x.md`)).resolves.toBeNull();
    const atom = atoms.agentFileMetadata({
      environmentId: agentId,
      input: { path: `${workspace}/out/x.md` },
    });
    const { registry, unmount } = await settle(atom);
    await expect.poll(() => AsyncResult.isSuccess(registry.get(atom))).toBe(true);
    expect(AsyncResult.getOrElse(registry.get(atom), () => undefined)).toBeNull();
    unmount();
  });
});
