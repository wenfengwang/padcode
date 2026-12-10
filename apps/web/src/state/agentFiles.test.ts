import { PaddockError } from "@paddockai/client";
import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const fake = vi.hoisted(() => ({ read: vi.fn(), run: vi.fn() }));

vi.mock("./paddockClient", () => ({
  readPaddockClient: () => ({
    agent: () => ({
      get: async () => ({ sandbox: { state: "awake" } }),
      files: { read: fake.read },
    }),
  }),
}));
vi.mock("../padcodeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../padcodeApi")>()),
  execInAgent: (_agentId: string, request: unknown) => fake.run(request),
}));
vi.mock("./agents", async () => {
  const reactivity = await import("effect/reactivity");
  return {
    agentEnvironmentsAtom: reactivity.Atom.make(
      reactivity.AsyncResult.initial<ReadonlyArray<{ readonly environmentId: string }>, Error>(),
    ),
  };
});
vi.mock("../rpc/atomRegistry", async () => {
  const reactivity = await import("effect/reactivity");
  return { appAtomRegistry: reactivity.AtomRegistry.make() };
});

import { PadcodeApiError } from "../padcodeApi";
import { agentEnvironmentsAtom } from "./agents";
import {
  agentFilesAccessAtom,
  readAgentFile,
  readAgentFileQuery,
  searchAgentEntries,
} from "./agentFiles";

const environmentId = EnvironmentId.make("agt_files_test");
const signal = new AbortController().signal;
const bytes = (text: string) => new TextEncoder().encode(text);
const paddockError = (status: number, reason: string | null = null) =>
  new PaddockError({ status, code: "error", message: `HTTP ${status}`, reason });

beforeEach(() => {
  fake.read.mockReset();
  fake.run.mockReset();
});

describe("readAgentFile", () => {
  it("reads the first MiB of a file under the working folder", async () => {
    fake.read.mockResolvedValue({ data: bytes("hello"), size: 5, range: null });
    await expect(
      readAgentFile(environmentId, { cwd: "/home/user/workspace", relativePath: "a b.md" }, signal),
    ).resolves.toEqual({
      relativePath: "a b.md",
      contents: "hello",
      byteLength: 5,
      truncated: false,
      exists: true,
    });
    expect(fake.read).toHaveBeenCalledWith(
      "/home/user/workspace/a b.md",
      { range: { start: 0, end: 1024 * 1024 - 1 } },
      { signal },
    );
  });

  it("marks a larger file truncated and reads an empty one as empty", async () => {
    fake.read.mockResolvedValueOnce({ data: bytes("head"), size: 9_000_000, range: null });
    await expect(
      readAgentFile(environmentId, { cwd: "/w", relativePath: "big.log" }, signal),
    ).resolves.toMatchObject({ contents: "head", byteLength: 9_000_000, truncated: true });
    fake.read.mockRejectedValueOnce(paddockError(416));
    await expect(
      readAgentFile(environmentId, { cwd: "/w", relativePath: "empty.txt" }, signal),
    ).resolves.toMatchObject({ contents: "", byteLength: 0, truncated: false, exists: true });
  });

  it("answers a missing optional file and rejects a missing required one", async () => {
    fake.read.mockRejectedValue(paddockError(404));
    await expect(
      readAgentFile(
        environmentId,
        { cwd: "/w", relativePath: "t3.json", allowMissing: true },
        signal,
      ),
    ).resolves.toMatchObject({ exists: false, contents: "" });
    await expect(
      readAgentFile(environmentId, { cwd: "/w", relativePath: "gone.txt" }, signal),
    ).rejects.toBeInstanceOf(PaddockError);
  });

  it("refuses binary contents", async () => {
    fake.read.mockResolvedValue({ data: new Uint8Array([0x89, 0x00, 0x01]), size: 3, range: null });
    await expect(
      readAgentFile(environmentId, { cwd: "/w", relativePath: "logo.png" }, signal),
    ).rejects.toMatchObject({ _tag: "ProjectReadFileError", failure: "binary_file" });
  });
});

describe("agent file queries", () => {
  it("reports a folder read as not a file", async () => {
    fake.read.mockRejectedValue(paddockError(409, "file_type"));
    const result = await executeAtomQuery(
      AtomRegistry.make(),
      readAgentFileQuery({ environmentId, input: { cwd: "/w", relativePath: "src" } }),
      { reportFailure: false },
    );
    expect(result._tag).toBe("Failure");
    expect(result._tag === "Failure" && squashAtomCommandFailure(result)).toMatchObject({
      _tag: "ProjectReadFileError",
      failure: "path_not_file",
    });
  });

  it("ranks one rg --files listing for every query in the same folder", async () => {
    fake.run.mockResolvedValue({
      exitCode: 0,
      signal: null,
      stdout: "./src/Button.tsx\n./README.md\n",
      stderr: "",
      truncated: false,
      durationMs: 2,
    });
    const registry = AtomRegistry.make();
    const search = (query: string) =>
      executeAtomQuery(
        registry,
        searchAgentEntries({ environmentId, input: { cwd: "/w", query, limit: 10, kind: "file" } }),
        { reportFailure: false },
      );
    const first = await search("butt");
    const second = await search("read");
    expect(first._tag === "Success" && first.value.entries[0]?.path).toBe("src/Button.tsx");
    expect(second._tag === "Success" && second.value.entries[0]?.path).toBe("README.md");
    expect(fake.run).toHaveBeenCalledOnce();
    expect(fake.run.mock.calls[0]?.[0]).toMatchObject({
      command: ["rg", "--files", "--hidden", "--glob=!.git", "."],
      cwd: "/w",
    });
  });

  it("says rg is missing when the sandbox has no such command", async () => {
    fake.run.mockRejectedValue(
      new PadcodeApiError({ status: 404, code: "command_not_found", message: "rg is missing" }),
    );
    const result = await executeAtomQuery(
      AtomRegistry.make(),
      searchAgentEntries({ environmentId, input: { cwd: "/w", query: "x", limit: 5 } }),
      { reportFailure: false },
    );
    expect(result._tag).toBe("Failure");
    expect(result._tag === "Failure" && squashAtomCommandFailure(result)).toMatchObject({
      detail: expect.stringContaining("ripgrep"),
    });
  });
});

describe("agentFilesAccessAtom", () => {
  it("follows the user's agent list", () => {
    const registry = AtomRegistry.make();
    const access = () => registry.get(agentFilesAccessAtom(environmentId));
    const agents = agentEnvironmentsAtom as unknown as Atom.Writable<
      AsyncResult.AsyncResult<ReadonlyArray<{ readonly environmentId: string }>, Error>
    >;
    expect(access()).toMatchObject({ canReadFiles: false, isPending: true });
    registry.set(agents, AsyncResult.fail(new Error("offline")));
    expect(access()).toMatchObject({ canReadFiles: false, isPending: false });
    expect(access().error).not.toBeNull();
    registry.set(agents, AsyncResult.success([{ environmentId: "agt_other" }]));
    expect(access()).toMatchObject({ canReadFiles: false, canWriteFiles: false });
    registry.set(agents, AsyncResult.success([{ environmentId }]));
    expect(access()).toEqual({
      canReadFiles: true,
      canWriteFiles: true,
      isPending: false,
      error: null,
    });
  });
});
