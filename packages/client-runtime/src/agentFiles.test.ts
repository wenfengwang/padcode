import { type ExecResult, type FileEntry, PaddockError } from "@paddockai/client";
import { describe, expect, it } from "vite-plus/test";

import {
  agentAbsolutePath,
  agentContentSearchCommand,
  agentContentSearchResult,
  agentFileListPaths,
  agentParentPath,
  agentProjectEntries,
  agentRelativePath,
  AgentFileTooLargeError,
  agentSandboxPath,
  checkFileContent,
  isBinaryContent,
  isRgPatternError,
  readAgentFileChunks,
  AgentFileReadMismatchError,
  searchAgentFilePaths,
} from "./agentFiles.ts";

const exec = (stdout: string, exitCode = 0, truncated = false, stderr = ""): ExecResult => ({
  exitCode,
  signal: null,
  stdout,
  stderr,
  truncated,
  durationMs: 3,
});

const entry = (
  path: string,
  type: FileEntry["type"],
  targetType: FileEntry["targetType"] = null,
): FileEntry => ({
  path,
  type,
  size: 0,
  modifiedAt: "2026-12-09T00:00:00Z",
  mode: "0644",
  target: null,
  targetType,
});

describe("agent sandbox paths", () => {
  it("joins a relative path to the working folder and keeps absolute paths", () => {
    expect(agentSandboxPath("/home/user/workspace", "src/a b.ts")).toBe(
      "/home/user/workspace/src/a b.ts",
    );
    expect(agentSandboxPath("/home/user/workspace/", "")).toBe("/home/user/workspace");
    expect(agentSandboxPath("/home/user/workspace", "./src/")).toBe("/home/user/workspace/src");
    expect(agentSandboxPath("/home/user/workspace", "/etc/hosts")).toBe("/etc/hosts");
  });

  it("makes sandbox paths relative to the working folder", () => {
    expect(agentRelativePath("/home/user/workspace", "/home/user/workspace/src/a.ts")).toBe(
      "src/a.ts",
    );
    expect(agentRelativePath("/home/user/workspace", "/home/user/workspace")).toBe("");
    expect(agentRelativePath("/home/user/workspace", "/home/user/workspace2/a.ts")).toBe(
      "/home/user/workspace2/a.ts",
    );
  });
});

describe("agent absolute paths", () => {
  it("reads ~ as the agent's home and a relative path as under the workspace", () => {
    expect(agentAbsolutePath("~/notes/a.md")).toBe("/home/user/notes/a.md");
    expect(agentAbsolutePath("~")).toBe("/home/user");
    expect(agentAbsolutePath("src/../a.md")).toBe("/home/user/workspace/a.md");
    expect(agentAbsolutePath("/etc/hosts/")).toBe("/etc/hosts");
    expect(agentParentPath("/home/user/workspace/a.md")).toBe("/home/user/workspace");
    expect(agentParentPath("/etc")).toBe("/");
  });
});

describe("agentProjectEntries", () => {
  it("lists folders first, follows symlinks and drops other entries", () => {
    expect(
      agentProjectEntries("/w", [
        entry("/w/src/b.ts", "file"),
        entry("/w/src/lib", "directory"),
        entry("/w/src/a.ts", "file"),
        entry("/w/src/link", "symlink", "directory"),
        entry("/w/src/fifo", "other"),
        entry("/w/src/dangling", "symlink", null),
      ]),
    ).toEqual([
      { path: "src/lib", kind: "directory" },
      { path: "src/link", kind: "directory" },
      { path: "src/a.ts", kind: "file" },
      { path: "src/b.ts", kind: "file" },
    ]);
  });
});

describe("isBinaryContent", () => {
  it("finds a NUL byte in the first block", () => {
    expect(isBinaryContent(new TextEncoder().encode("plain text"))).toBe(false);
    expect(isBinaryContent(new Uint8Array([0x89, 0x50, 0x00, 0x47]))).toBe(true);
  });
});

describe("path search", () => {
  const { paths } = agentFileListPaths(
    exec("./src/components/Button.tsx\n./src/index.ts\n./README.md\n./docs/logo.png\n"),
  )!;

  it("reads rg --files output", () => {
    expect(paths).toEqual([
      "src/components/Button.tsx",
      "src/index.ts",
      "README.md",
      "docs/logo.png",
    ]);
    expect(agentFileListPaths(exec("", 1))).toEqual({ paths: [], truncated: false });
    expect(agentFileListPaths(exec("", 2, false, "rg: ./x: Permission denied"))).toBeNull();
  });

  it("keeps what rg printed before an error and drops a cut-off last line", () => {
    expect(
      agentFileListPaths(exec("./a.ts\n./b.ts\n", 2, false, "rg: ./x: Permission denied")),
    ).toEqual({
      paths: ["a.ts", "b.ts"],
      truncated: true,
    });
    expect(agentFileListPaths(exec("./a.ts\n./b.t", 0, true))).toEqual({
      paths: ["a.ts"],
      truncated: true,
    });
  });

  it("ranks file name matches first and adds folders", () => {
    const result = searchAgentFilePaths(paths, { query: "@butt", limit: 10 }, false);
    expect(result.entries[0]).toEqual({ path: "src/components/Button.tsx", kind: "file" });
    expect(
      searchAgentFilePaths(paths, { query: "comp", limit: 10, kind: "directory" }, false).entries,
    ).toEqual([{ path: "src/components", kind: "directory" }]);
  });

  it("filters images, limits and reports truncation", () => {
    expect(
      searchAgentFilePaths(paths, { query: "", limit: 10, imageOnly: true }, false).entries,
    ).toEqual([{ path: "docs/logo.png", kind: "file" }]);
    const limited = searchAgentFilePaths(paths, { query: "", limit: 2, kind: "file" }, false);
    expect(limited.entries).toEqual([
      { path: "README.md", kind: "file" },
      { path: "docs/logo.png", kind: "file" },
    ]);
    expect(limited.truncated).toBe(true);
    expect(searchAgentFilePaths(paths, { query: "readme", limit: 5 }, true).truncated).toBe(true);
  });
});

describe("content search", () => {
  it("builds the rg command from the search options", () => {
    expect(
      agentContentSearchCommand({
        query: "-x",
        caseSensitive: false,
        wholeWord: true,
        useRegex: false,
      }),
    ).toEqual([
      "rg",
      "--json",
      "--hidden",
      "--glob=!.git",
      "--max-count=100",
      "--ignore-case",
      "--word-regexp",
      "--fixed-strings",
      "-e",
      "-x",
      ".",
    ]);
  });

  it("maps rg --json matches with byte offsets to character ranges", () => {
    const stdout = [
      JSON.stringify({ type: "begin", data: { path: { text: "./src/é.ts" } } }),
      JSON.stringify({
        type: "match",
        data: {
          path: { text: "./src/é.ts" },
          lines: { text: "const é = needle;\n" },
          line_number: 3,
          submatches: [{ match: { text: "needle" }, start: 11, end: 17 }],
        },
      }),
      JSON.stringify({
        type: "match",
        data: {
          path: { text: "./b.ts" },
          lines: { text: "needle\r\n" },
          line_number: 1,
          submatches: [{ match: { text: "needle" }, start: 0, end: 6 }],
        },
      }),
      JSON.stringify({ type: "summary", data: {} }),
    ].join("\n");
    expect(agentContentSearchResult(exec(stdout), 10)).toEqual({
      matches: [
        {
          path: "src/é.ts",
          lineNumber: 3,
          lineContent: "const é = needle;",
          matchRanges: [{ start: 10, end: 16 }],
        },
        { path: "b.ts", lineNumber: 1, lineContent: "needle", matchRanges: [{ start: 0, end: 6 }] },
      ],
      truncated: false,
    });
    expect(agentContentSearchResult(exec(stdout), 1)?.truncated).toBe(true);
    expect(agentContentSearchResult(exec("", 1), 10)).toEqual({ matches: [], truncated: false });
    expect(
      agentContentSearchResult(exec(stdout, 2, false, "rg: ./x: Permission denied"), 10)?.truncated,
    ).toBe(true);
  });

  it("tells a bad pattern from other rg errors", () => {
    const badPattern = exec(
      "",
      2,
      false,
      "regex parse error:\n    (\n    ^\nerror: unclosed group",
    );
    expect(agentContentSearchResult(badPattern, 10)).toBeNull();
    expect(isRgPatternError(badPattern)).toBe(true);
    expect(isRgPatternError(exec("", 2, false, "rg: ./x: Permission denied"))).toBe(false);
  });
});

describe("checkFileContent", () => {
  const content = (
    length: number,
    size: number,
    range: { readonly start: number; readonly end: number } | null,
  ) => ({ data: new Uint8Array(length), size, range });

  it.each([
    { read: "a whole file", content: content(10, 10, null), start: 0 },
    { read: "an empty file", content: content(0, 0, null), start: 0 },
    { read: "a range", content: content(4, 10, { start: 4, end: 7 }), start: 4 },
    { read: "the last range", content: content(2, 10, { start: 8, end: 9 }), start: 8 },
  ])("accepts $read as declared", ({ content, start }) => {
    expect(() => checkFileContent(content, start)).not.toThrow();
  });

  it.each([
    {
      read: "React Native's [object ReadableStream] for a range",
      content: content(23, 60_010, { start: 0, end: 60_009 }),
      start: 0,
      expected: 60_010,
      received: 23,
    },
    {
      read: "a range that starts elsewhere",
      content: content(4, 10, { start: 0, end: 3 }),
      start: 4,
      expected: 4,
      received: 4,
    },
    {
      read: "a range past the file's end",
      content: content(4, 10, { start: 8, end: 11 }),
      start: 8,
      expected: 4,
      received: 4,
    },
    {
      read: "the whole file for a later range",
      content: content(10, 10, null),
      start: 4,
      expected: 6,
      received: 10,
    },
  ])("refuses $read", ({ content, start, expected, received }) => {
    expect(() => checkFileContent(content, start)).toThrow(
      expect.objectContaining({ _tag: "AgentFileReadMismatchError", start, expected, received }),
    );
  });
});

describe("readAgentFileChunks", () => {
  const file = Uint8Array.from({ length: 10 }, (_, index) => index);
  const reader = (bytes: Uint8Array) => {
    const ranges: Array<{ start: number; end: number }> = [];
    const read = async (range: { readonly start: number; readonly end: number }) => {
      ranges.push({ ...range });
      if (range.start >= bytes.length) {
        throw new PaddockError({ status: 416, code: "range_not_satisfiable", message: "range" });
      }
      const end = Math.min(range.end, bytes.length - 1);
      return {
        data: bytes.slice(range.start, end + 1),
        size: bytes.length,
        range: { start: range.start, end },
      };
    };
    return { ranges, read };
  };

  it("reads the file in ranges until its size", async () => {
    const { ranges, read } = reader(file);
    const chunks = await readAgentFileChunks(read, { maxBytes: 100, chunkBytes: 4 });
    expect(chunks.map((chunk) => Array.from(chunk))).toEqual([
      [0, 1, 2, 3],
      [4, 5, 6, 7],
      [8, 9],
    ]);
    expect(ranges).toEqual([
      { start: 0, end: 3 },
      { start: 4, end: 7 },
      { start: 8, end: 11 },
    ]);
  });

  it("reads an empty file as no chunks", async () => {
    await expect(
      readAgentFileChunks(reader(new Uint8Array()).read, { maxBytes: 100, chunkBytes: 4 }),
    ).resolves.toEqual([]);
  });

  it("refuses a file over the limit after its first range", async () => {
    const { ranges, read } = reader(file);
    await expect(readAgentFileChunks(read, { maxBytes: 8, chunkBytes: 4 })).rejects.toBeInstanceOf(
      AgentFileTooLargeError,
    );
    expect(ranges).toHaveLength(1);
  });

  it("stops at a range whose bytes are not the length the server declared", async () => {
    const size = 187_115;
    const ranges: Array<{ start: number; end: number }> = [];
    const short = async (range: { readonly start: number; readonly end: number }) => {
      ranges.push({ ...range });
      return { data: new Uint8Array(23), size, range: { start: range.start, end: size - 1 } };
    };
    await expect(readAgentFileChunks(short, { maxBytes: 1_000_000 })).rejects.toEqual(
      new AgentFileReadMismatchError({ start: 0, expected: size, received: 23 }),
    );
    expect(ranges).toHaveLength(1);
  });

  it("stops at a range that starts elsewhere or a whole file sent for a later range", async () => {
    const { read } = reader(file);
    const elsewhere = async (range: { readonly start: number; readonly end: number }) =>
      read(range.start === 0 ? range : { start: 0, end: range.end - range.start });
    await expect(
      readAgentFileChunks(elsewhere, { maxBytes: 100, chunkBytes: 4 }),
    ).rejects.toBeInstanceOf(AgentFileReadMismatchError);
    const ignoresRange = async () => ({ data: file, size: file.length, range: null });
    await expect(
      readAgentFileChunks((range) => (range.start === 0 ? read(range) : ignoresRange()), {
        maxBytes: 100,
        chunkBytes: 4,
      }),
    ).rejects.toBeInstanceOf(AgentFileReadMismatchError);
  });

  it("passes other read failures on", async () => {
    const failure = new PaddockError({ status: 404, code: "not_found", message: "missing" });
    await expect(
      readAgentFileChunks(() => Promise.reject(failure), { maxBytes: 100 }),
    ).rejects.toBe(failure);
  });
});
