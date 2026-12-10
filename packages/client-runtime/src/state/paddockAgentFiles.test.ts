import { PaddockError, type PaddockClient } from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { createPaddockAgentFileAtoms } from "./paddockAgentFiles.ts";

const agentId = EnvironmentId.make("agt_1");

function fakeClient(
  states: ReadonlyArray<string>,
  file: Uint8Array | null,
  onGet: () => void = () => undefined,
) {
  const calls: string[] = [];
  let asked = 0;
  const client = {
    agent: (id: string) => {
      expect(id).toBe(agentId);
      return {
        get: async () => {
          calls.push("get");
          onGet();
          return { sandbox: { state: states[Math.min(asked++, states.length - 1)] } };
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
  );
  return { atoms, calls };
}

describe("readAgentFile", () => {
  it("reads an optional config file once the sandbox is awake, and a missing one is no config", async () => {
    const { atoms, calls } = fakeClient(["awake"], null);
    const result = await atoms.readAgentFile(
      agentId,
      { cwd: "/home/user/workspace", relativePath: "t3.json", allowMissing: true },
      new AbortController().signal,
    );
    expect(result).toMatchObject({ exists: false, contents: "" });
    expect(calls).toEqual(["get", "read /home/user/workspace/t3.json"]);
  });

  it("does not read an optional config file, or wake the sandbox, while it sleeps", async () => {
    const controller = new AbortController();
    const { atoms, calls } = fakeClient(["sleeping"], new TextEncoder().encode("{}"), () =>
      controller.abort(new Error("thread closed")),
    );
    const pending = atoms.readAgentFile(
      agentId,
      { cwd: "/home/user/workspace", relativePath: "t3.json", allowMissing: true },
      controller.signal,
    );
    await expect(pending).rejects.toThrow("thread closed");
    expect(calls).toEqual(["get"]);
  });

  it("reads a file the user opened without asking for the sandbox state", async () => {
    const { atoms, calls } = fakeClient(["sleeping"], new TextEncoder().encode("hello"));
    const result = await atoms.readAgentFile(
      agentId,
      { cwd: "/home/user/workspace", relativePath: "README.md" },
      new AbortController().signal,
    );
    expect(result).toMatchObject({ exists: true, contents: "hello" });
    expect(calls).toEqual(["read /home/user/workspace/README.md"]);
  });
});
