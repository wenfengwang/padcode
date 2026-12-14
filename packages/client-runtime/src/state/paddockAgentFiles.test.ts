import { PaddockError, type PaddockClient } from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import { agentRepositoryFolders, createPaddockAgentFileAtoms } from "./paddockAgentFiles.ts";
import { createPaddockSandboxActivity } from "./paddockSandbox.ts";

const agentId = EnvironmentId.make("agt_1");
const workspace = "/home/user/workspace";

function fakeClient(state: string, file: Uint8Array | null, onGet: () => void = () => undefined) {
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
    createPaddockSandboxActivity(() => client),
  );
  return { atoms, calls };
}

const t3Json = { cwd: workspace, relativePath: "t3.json", allowMissing: true };

async function settle(atom: Atom.Atom<AsyncResult.AsyncResult<unknown, unknown>>) {
  const registry = AtomRegistry.make();
  const unmount = registry.mount(atom);
  return { registry, unmount };
}

describe("readAgentFileQuery", () => {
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
