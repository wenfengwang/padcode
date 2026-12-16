import type { ExecRequest, PaddockClient } from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import { AtomRegistry } from "effect/reactivity";
import { mFallback } from "gt-i18n";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createProjectFaviconCache, type ProjectFaviconEntry } from "../projectFaviconCache.ts";
import {
  createPaddockProjectFavicons,
  parseProjectFaviconLookup,
  PROJECT_FAVICON_CANDIDATES,
} from "./paddockProjectFavicons.ts";
import { createPaddockResourceUrls } from "./paddockResourceUrls.ts";
import { createPaddockSandboxActivity } from "./paddockSandbox.ts";

const agentId = EnvironmentId.make("agt_icons");
const cwd = "/home/user/workspace/site";
const icon = new Uint8Array([60, 115, 118, 103, 47, 62]);

const calls = {
  state: "awake",
  execs: [] as ExecRequest[],
  stdout: "",
  reads: [] as string[],
  loads: [] as string[],
  loadFails: false,
};

const client = {
  agent: () => ({
    get: async () => ({ sandbox: { state: calls.state } }),
    files: {
      read: async (path: string, p: { range: { start: number; end: number } }) => {
        calls.reads.push(path);
        const end = Math.min(p.range.end, icon.length - 1);
        return {
          data: icon.slice(p.range.start, end + 1),
          size: icon.length,
          range: { start: p.range.start, end },
        };
      },
    },
  }),
} as unknown as PaddockClient;

function setup(stored: ReadonlyArray<ProjectFaviconEntry> = []) {
  const registry = AtomRegistry.make();
  const sandbox = createPaddockSandboxActivity({
    readAgents: async () => [{ ...(await client.agent(agentId).get()), id: agentId }],
  });
  const resourceUrls = createPaddockResourceUrls({
    paddock: () => client,
    gate: sandbox,
    sessionCwd: () => null,
    store: {
      write: async (file, chunks) => {
        for await (const _chunk of chunks);
        return { url: `mem://${file.name}`, free: () => {} };
      },
      kept: async () => null,
      keep: async () => {
        throw new Error("no attachments here");
      },
    },
    maxBytes: 1024,
    m: mFallback,
  });
  const imageCache = createProjectFaviconCache({
    storage: { list: async () => stored, put: async () => {}, remove: async () => {} },
    load: async (url) => {
      calls.loads.push(url);
      if (calls.loadFails) throw new Error("not an image the cache decodes");
      return "data:image/png;base64,aWNvbg==";
    },
  });
  const favicons = createPaddockProjectFavicons({
    exec: () => async (request) => {
      calls.execs.push(request);
      return { exitCode: 0, stdout: calls.stdout, stderr: "", timedOut: false } as never;
    },
    sandbox,
    resourceUrls,
    imageCache,
    registry,
  });
  return { registry, sandbox, favicons };
}

beforeEach(() => {
  calls.state = "awake";
  calls.execs = [];
  calls.stdout = "";
  calls.reads = [];
  calls.loads = [];
  calls.loadFails = false;
});

describe("parseProjectFaviconLookup", () => {
  it("reads the found file and a revision from its checksum and size", () => {
    expect(parseProjectFaviconLookup("3141592 6 public/favicon.svg\n")).toEqual({
      path: "public/favicon.svg",
      size: 6,
      revision: "3141592-6",
    });
    expect(parseProjectFaviconLookup("12 34 icons/my icon.png")).toMatchObject({
      path: "icons/my icon.png",
    });
    expect(parseProjectFaviconLookup("")).toBeNull();
  });
});

describe("createPaddockProjectFavicons", () => {
  const target = { environmentId: agentId, cwd };

  it("finds a project's icon in its sandbox folder, reads it once and caches the image", async () => {
    calls.stdout = "3141592 6 public/favicon.svg\n";
    const { registry, sandbox, favicons } = setup();
    const userAction = vi.spyOn(sandbox, "userAction");
    const release = registry.mount(favicons.urlAtom(target));
    await vi.waitFor(() =>
      expect(registry.get(favicons.urlAtom(target))).toBe("data:image/png;base64,aWNvbg=="),
    );
    expect(calls.execs).toEqual([
      {
        command: [
          "sh",
          "-c",
          expect.stringContaining("cksum"),
          "sh",
          ...PROJECT_FAVICON_CANDIDATES,
        ],
        cwd,
        timeoutSeconds: 30,
      },
    ]);
    expect(calls.reads).toContain(`${cwd}/public/favicon.svg`);
    expect(calls.loads).toEqual(["mem://favicon.svg"]);
    release();

    favicons.refresh(target);
    expect(userAction).not.toHaveBeenCalled();
    const again = registry.mount(favicons.urlAtom(target));
    await vi.waitFor(() => expect(calls.execs).toHaveLength(2));
    await vi.waitFor(() =>
      expect(registry.get(favicons.urlAtom(target))).toBe("data:image/png;base64,aWNvbg=="),
    );
    expect(calls.loads).toHaveLength(1);
    again();
  });

  it("looks at the project's chosen icon first", async () => {
    const { registry, favicons } = setup();
    const chosen = { ...target, faviconPath: "brand/logo.svg" };
    const release = registry.mount(favicons.urlAtom(chosen));
    await vi.waitFor(() => expect(calls.execs).toHaveLength(1));
    expect(calls.execs[0]!.command.slice(4, 6)).toEqual(["brand/logo.svg", "favicon.svg"]);
    await vi.waitFor(() => expect(registry.get(favicons.urlAtom(chosen))).toBeNull());
    expect(calls.reads).toEqual([]);
    release();
  });

  it("never looks or reads while the sandbox sleeps, and shows the stored icon meanwhile", async () => {
    calls.state = "sleeping";
    calls.stdout = "3141592 6 favicon.ico\n";
    const { registry, favicons } = setup([
      {
        environmentId: agentId,
        cwd,
        faviconPath: null,
        revision: "3141592-6",
        dataUrl: "data:image/png;base64,c3RvcmVk",
      },
    ]);
    const release = registry.mount(favicons.urlAtom(target));
    await vi.waitFor(() =>
      expect(registry.get(favicons.urlAtom(target))).toBe("data:image/png;base64,c3RvcmVk"),
    );
    expect(calls.execs).toEqual([]);
    expect(calls.reads).toEqual([]);
    release();
  });

  it("shows no icon when the project has none", async () => {
    const { registry, favicons } = setup([
      {
        environmentId: agentId,
        cwd,
        faviconPath: null,
        revision: "old",
        dataUrl: "data:image/png;base64,b2xk",
      },
    ]);
    const release = registry.mount(favicons.urlAtom(target));
    await vi.waitFor(() => expect(calls.execs).toHaveLength(1));
    await vi.waitFor(() => expect(registry.get(favicons.urlAtom(target))).toBeNull());
    expect(calls.reads).toEqual([]);
    release();
  });

  it("never reads a file too large to cache", async () => {
    calls.stdout = `3141592 ${5 * 1024 * 1024} public/favicon.png\n`;
    const { registry, favicons } = setup();
    const release = registry.mount(favicons.urlAtom(target));
    await vi.waitFor(() => expect(calls.execs).toHaveLength(1));
    await vi.waitFor(() => expect(registry.get(favicons.urlAtom(target))).toBeNull());
    expect(calls.reads).toEqual([]);
    release();
  });

  it("reads a file the cache cannot take once, and shows no icon for it", async () => {
    calls.stdout = "3141592 6 Resources/AppIcon.icns\n";
    calls.loadFails = true;
    const { registry, favicons } = setup();
    const release = registry.mount(favicons.urlAtom(target));
    await vi.waitFor(() => expect(calls.loads).toHaveLength(1));
    await vi.waitFor(() => expect(registry.get(favicons.urlAtom(target))).toBeNull());
    release();

    favicons.refresh(target);
    const again = registry.mount(favicons.urlAtom(target));
    await vi.waitFor(() => expect(calls.execs).toHaveLength(2));
    expect(calls.loads).toHaveLength(1);
    again();
  });

  it("looks again while the icon stays on screen, sooner when none was found", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { registry, favicons } = setup();
      const release = registry.mount(favicons.urlAtom(target));
      await vi.waitFor(() => expect(calls.execs).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      await vi.waitFor(() => expect(calls.execs).toHaveLength(2));

      calls.stdout = "3141592 6 favicon.svg\n";
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      await vi.waitFor(() => expect(calls.execs).toHaveLength(3));
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(calls.execs).toHaveLength(3);
      await vi.advanceTimersByTimeAsync(13 * 60_000);
      await vi.waitFor(() => expect(calls.execs).toHaveLength(4));
      release();
    } finally {
      vi.useRealTimers();
    }
  });
});
