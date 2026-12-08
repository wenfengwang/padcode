// @effect-diagnostics nodeBuiltinImport:off - resume coverage writes, appends
// to, and truncates real transcript files byte-exactly, mirroring the reader's
// own deliberate node:fs usage.
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeZlib from "node:zlib";

import { afterEach, assert, beforeEach, describe, it } from "@effect/vitest";
import { type TranscriptUsageFormat } from "@t3tools/provider-core/server/usage";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Schema from "effect/Schema";

import { grokUsageFormat } from "./grokTranscriptUsage.ts";
import {
  listTranscriptFiles,
  physicalSourceIdOf,
  readPhysicalSourceId,
  readTranscriptRecords,
  transcriptLineGate,
} from "./usageTranscriptReader.ts";

let dir: string;

beforeEach(async () => {
  dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "usage-reader-test-"));
});

afterEach(async () => {
  await NodeFSP.rm(dir, { recursive: true, force: true });
});

function grokLine(id: number, outputTokens: number): string {
  return `${JSON.stringify({
    timestamp: 1785578400,
    params: {
      sessionId: "session-1",
      update: {
        sessionUpdate: "turn_completed",
        prompt_id: `prompt_${id}`,
        usage: { inputTokens: 10, outputTokens },
      },
    },
  })}\n`;
}

describe("compressed transcripts", () => {
  it("discovers nested plain and zstd JSONL files within the requested window", async () => {
    const nested = NodePath.join(dir, "nested");
    await NodeFSP.mkdir(nested);
    const plain = NodePath.join(dir, "active.jsonl");
    const compressed = NodePath.join(nested, "archived.jsonl.zst");
    const old = NodePath.join(nested, "old.jsonl.zst");
    await NodeFSP.writeFile(plain, grokLine(1, 5));
    await NodeFSP.writeFile(compressed, NodeZlib.zstdCompressSync(grokLine(2, 7)));
    await NodeFSP.writeFile(old, NodeZlib.zstdCompressSync(grokLine(3, 11)));
    await NodeFSP.writeFile(NodePath.join(nested, "unrelated.zst"), "ignored");
    await NodeFSP.writeFile(NodePath.join(nested, "partial.jsonl.zst.tmp"), "ignored");
    await NodeFSP.utimes(old, 1, 1);

    const listed = await listTranscriptFiles(dir, Date.parse("2026-01-01T00:00:00Z"));
    assert.deepStrictEqual(
      listed.files.map((file) => file.path).sort(),
      [plain, compressed].sort(),
    );
    assert.strictEqual(listed.failedPaths, 0);
    assert.isAbove(listed.files.find((file) => file.path === compressed)?.size ?? 0, 0);
  });

  it.skipIf(HostProcess.Platform.defaultValue() === "win32")(
    "skips transcript-named entries that are not regular files",
    async () => {
      const ordinary = NodePath.join(dir, "ordinary.jsonl");
      await NodeFSP.writeFile(ordinary, grokLine(1, 5));
      // Opening a FIFO without a writer blocks forever, so a queued one hangs the scan.
      NodeChildProcess.execFileSync("mkfifo", [NodePath.join(dir, "session.jsonl")]);

      const listed = await listTranscriptFiles(dir, 0);
      assert.deepStrictEqual(
        listed.files.map((file) => file.path),
        [ordinary],
      );
    },
  );

  it("lists files in directory order when more directories wait than it reads at once", async () => {
    for (let index = 0; index < 40; index += 1) {
      const nested = NodePath.join(dir, `project-${index}`, "sessions");
      await NodeFSP.mkdir(nested, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(nested, "a.jsonl"), "");
      await NodeFSP.writeFile(NodePath.join(nested, "..", "b.jsonl"), "");
    }
    // Usage that two transcripts share counts in the first one listed, so the order is part of the result.
    const inOrder = async (folder: string): Promise<string[]> => {
      const paths: string[] = [];
      for (const entry of await NodeFSP.readdir(folder, { withFileTypes: true })) {
        const child = NodePath.join(folder, entry.name);
        if (entry.isDirectory()) paths.push(...(await inOrder(child)));
        else paths.push(child);
      }
      return paths;
    };
    const listed = await listTranscriptFiles(dir, 0);
    assert.deepStrictEqual(
      listed.files.map((file) => file.path),
      await inOrder(dir),
    );
  });

  it("ignores a prior resume position and rereads compressed transcripts from their start", async () => {
    const plain = NodePath.join(dir, "updates.jsonl");
    const content = grokLine(1, 9);
    await NodeFSP.writeFile(plain, content);
    const first = await readTranscriptRecords(plain, grokUsageFormat);
    assert.isNotNull(first);

    const compressed = plain + ".zst";
    await NodeFSP.writeFile(compressed, NodeZlib.zstdCompressSync(content + grokLine(2, 21)));
    const actual = await readTranscriptRecords(compressed, grokUsageFormat, first.position);
    assert.isNotNull(actual);
    assert.isFalse(actual.resumed);
    assert.deepStrictEqual(
      actual.records.map((record) => record.totals.outputTokens),
      [9, 21],
    );
    const repeated = await readTranscriptRecords(compressed, grokUsageFormat, actual.position);
    assert.isNotNull(repeated);
    assert.isFalse(repeated.resumed);
    assert.deepStrictEqual(repeated.records, actual.records);
  });

  it("returns null for zstd decoder errors rather than caching an empty parse", async () => {
    const path = NodePath.join(dir, "corrupt.jsonl.zst");
    await NodeFSP.writeFile(path, "not a zstd frame");
    assert.isNull(await readTranscriptRecords(path, grokUsageFormat));
  });
});

describe("readTranscriptRecords resume", () => {
  it.each([
    { mode: "buffered", streamingThresholdBytes: Infinity },
    { mode: "streaming", streamingThresholdBytes: 0 },
  ])("counts malformed tails once across $mode reads and resume", async (options) => {
    const format: TranscriptUsageFormat<{ errors: number }> = {
      ...grokUsageFormat,
      selectFields: { ...grokUsageFormat.selectFields, usage: true },
      usageMarkers: [...grokUsageFormat.usageMarkers, '"malformed"'],
      state: {
        initial: () => ({ errors: 0 }),
        schema: Schema.Struct({ errors: Schema.Number }),
      },
      parseLine(line, state) {
        return this.parseProjected(JSON.parse(line), state);
      },
      parseProjected(value, state) {
        if (
          typeof value === "object" &&
          value !== null &&
          "usage" in value &&
          value.usage === "malformed"
        ) {
          state.errors += 1;
          return [];
        }
        return grokUsageFormat.parseProjected(value, undefined);
      },
      readMalformedRecords: (state: { errors: number }) => Array(state.errors).fill(0),
    };
    const path = NodePath.join(dir, "diagnostics.jsonl");
    const malformed = JSON.stringify({ usage: "malformed" });
    // Completed lines enter the projected parser only when they cross a stream chunk.
    const committed = `${JSON.stringify({ usage: "malformed", padding: "x".repeat(256 * 1024) })}\n${grokLine(1, 5)}`;
    await NodeFSP.writeFile(path, committed + malformed);

    const first = await readTranscriptRecords(path, format, undefined, options);
    assert.isNotNull(first);
    assert.deepStrictEqual(
      first.records.map((record) => record.totals.outputTokens),
      [5],
    );
    assert.deepStrictEqual(first.tailRecords, []);
    assert.strictEqual(first.position.resumeOffset, Buffer.byteLength(committed));
    assert.deepStrictEqual(first.position.state, { errors: 1 });
    assert.strictEqual(first.malformedRecords.length, 2);

    const savedPosition = JSON.parse(JSON.stringify(first.position));
    await NodeFSP.appendFile(path, `\n${grokLine(2, 7)}${malformed}\n`);
    const resumed = await readTranscriptRecords(path, format, savedPosition, options);
    assert.isNotNull(resumed);
    assert.isTrue(resumed.resumed);
    assert.deepStrictEqual(
      resumed.records.map((record) => record.totals.outputTokens),
      [7],
    );
    assert.deepStrictEqual(resumed.position.state, { errors: 3 });
    assert.strictEqual(resumed.malformedRecords.length, 3);

    const full = await readTranscriptRecords(path, format, undefined, options);
    assert.isNotNull(full);
    assert.deepStrictEqual([...first.records, ...resumed.records], full.records);
    assert.deepStrictEqual(resumed.tailRecords, full.tailRecords);
    assert.deepStrictEqual(resumed.position, full.position);
    assert.deepStrictEqual(resumed.malformedRecords, full.malformedRecords);
  });

  it("parses only appended lines when resuming a grown file", async () => {
    const path = NodePath.join(dir, "updates.jsonl");
    await NodeFSP.writeFile(path, grokLine(1, 5) + grokLine(2, 7));
    const first = await readTranscriptRecords(path, grokUsageFormat);
    assert.isNotNull(first);
    assert.strictEqual(first.records.length, 2);
    assert.isFalse(first.resumed);
    assert.deepStrictEqual(first.malformedRecords, []);

    await NodeFSP.appendFile(path, grokLine(3, 11));
    const second = await readTranscriptRecords(path, grokUsageFormat, first.position);
    assert.isNotNull(second);
    assert.isTrue(second.resumed);
    assert.strictEqual(second.records.length, 1);
    assert.strictEqual(second.records[0]?.totals.outputTokens, 11);

    const full = await readTranscriptRecords(path, grokUsageFormat);
    assert.isNotNull(full);
    assert.deepStrictEqual([...first.records, ...second.records], [...full.records]);
  });

  it("defers an unterminated trailing line to tailRecords, then consumes it once terminated", async () => {
    const path = NodePath.join(dir, "updates.jsonl");
    const unterminated = grokLine(2, 7).trimEnd();
    await NodeFSP.writeFile(path, grokLine(1, 5) + unterminated);
    const first = await readTranscriptRecords(path, grokUsageFormat);
    assert.isNotNull(first);
    assert.strictEqual(first.records.length, 1);
    assert.strictEqual(first.tailRecords.length, 1);
    assert.strictEqual(first.tailRecords[0]?.totals.outputTokens, 7);

    await NodeFSP.appendFile(path, `\n${grokLine(3, 11)}`);
    const second = await readTranscriptRecords(path, grokUsageFormat, first.position);
    assert.isNotNull(second);
    assert.isTrue(second.resumed);
    assert.deepStrictEqual(
      second.records.map((record) => record.totals.outputTokens),
      [7, 11],
    );
    assert.strictEqual(second.tailRecords.length, 0);
  });

  it("re-parses from the start when the guard bytes no longer match", async () => {
    const path = NodePath.join(dir, "updates.jsonl");
    await NodeFSP.writeFile(path, grokLine(1, 5));
    const first = await readTranscriptRecords(path, grokUsageFormat);
    assert.isNotNull(first);

    await NodeFSP.writeFile(path, grokLine(4, 13) + grokLine(5, 17));
    const second = await readTranscriptRecords(path, grokUsageFormat, first.position);
    assert.isNotNull(second);
    assert.isFalse(second.resumed);
    assert.deepStrictEqual(
      second.records.map((record) => record.totals.outputTokens),
      [13, 17],
    );
  });

  it("re-parses a grown replacement file even when its guard bytes match", async () => {
    const path = NodePath.join(dir, "updates.jsonl");
    await NodeFSP.writeFile(path, grokLine(1, 5) + grokLine(2, 7));
    const first = await readTranscriptRecords(path, grokUsageFormat);
    assert.isNotNull(first);

    const replacement = NodePath.join(dir, "updates.jsonl.tmp");
    await NodeFSP.writeFile(replacement, grokLine(1, 9) + grokLine(2, 7) + grokLine(3, 13));
    await NodeFSP.rename(replacement, path);
    const second = await readTranscriptRecords(path, grokUsageFormat, first.position);
    assert.isNotNull(second);
    assert.isFalse(second.resumed);
    assert.deepStrictEqual(
      second.records.map((record) => record.totals.outputTokens),
      [9, 7, 13],
    );
  });

  it("re-parses from the start when the file shrank below the resume point", async () => {
    const path = NodePath.join(dir, "updates.jsonl");
    await NodeFSP.writeFile(path, grokLine(1, 5) + grokLine(2, 7));
    const first = await readTranscriptRecords(path, grokUsageFormat);
    assert.isNotNull(first);

    await NodeFSP.writeFile(path, grokLine(3, 11));
    const second = await readTranscriptRecords(path, grokUsageFormat, first.position);
    assert.isNotNull(second);
    assert.isFalse(second.resumed);
    assert.deepStrictEqual(
      second.records.map((record) => record.totals.outputTokens),
      [11],
    );
  });

  it("parses a line larger than one stream chunk", async () => {
    const path = NodePath.join(dir, "updates.jsonl");
    const bigLine = `${JSON.stringify({
      timestamp: 1785578400,
      padding: "x".repeat(512 * 1024),
      params: {
        sessionId: "session-1",
        update: {
          sessionUpdate: "turn_completed",
          prompt_id: "prompt_big",
          usage: { inputTokens: 10, outputTokens: 42 },
        },
      },
    })}\n`;
    await NodeFSP.writeFile(path, bigLine + grokLine(2, 7));

    const parsed = await readTranscriptRecords(path, grokUsageFormat);
    assert.isNotNull(parsed);
    assert.deepStrictEqual(
      parsed.records.map((record) => record.totals.outputTokens),
      [42, 7],
    );
  });
});

describe("transcriptLineGate", () => {
  const gates = {
    one: transcriptLineGate(['"usage"']),
    several: transcriptLineGate(['"token_count"', '"session_meta"', '"a.b(c)"']),
  };
  const markers = { one: ['"usage"'], several: ['"token_count"', '"session_meta"', '"a.b(c)"'] };

  it("matches markers beside multi-byte and malformed UTF-8", () => {
    const invalid = Buffer.from([0xff, 0xc3]);
    for (const kind of ["one", "several"] as const) {
      for (const marker of markers[kind]) {
        assert.isTrue(gates[kind](Buffer.from(`{"text":"日本語 é",${marker}:1}`)));
        assert.isTrue(gates[kind](Buffer.concat([invalid, Buffer.from(marker), invalid])));
        assert.isFalse(gates[kind](Buffer.from(`{"text":"日本語 é ${marker.slice(1, -1)}"}`)));
      }
    }
  });
});

describe("readPhysicalSourceId", () => {
  const scope = "0123456789abcdef0123456789abcdef";
  const windowsPath = "C:\\Users\\User\\.claude\\projects";

  // One NTFS directory the Windows server reads natively and the WSL server
  // through drvfs. The temp dir stands in for the drive's mount point.
  async function drvfsFixture(extraMounts: (escapedMountPoint: string) => string = () => "") {
    const mountPoint = NodePath.join(dir, "drive c");
    await NodeFSP.mkdir(NodePath.join(mountPoint, "Users", "User", ".claude", "projects"), {
      recursive: true,
    });
    const escaped = mountPoint.replaceAll(" ", "\\040");
    const mountInfoPath = NodePath.join(dir, "mountinfo");
    await NodeFSP.writeFile(
      mountInfoPath,
      [
        "24 1 8:32 / / rw,relatime shared:1 - ext4 /dev/sdc rw,discard",
        `81 24 0:61 / ${escaped} rw,noatime shared:2 - 9p C:\\134 rw,dirsync,aname=drvfs;path=C:\\;uid=1000;gid=1000;symlinkroot=/mnt/,mmap,access=client,msize=65536,trans=fd`,
        extraMounts(escaped),
      ].join("\n"),
    );
    return { mountPoint, mountInfoPath };
  }

  it("names a drvfs directory as the Windows server names it, whatever its typed case", async () => {
    const { mountPoint, mountInfoPath } = await drvfsFixture();
    const wslId = await readPhysicalSourceId(
      `${mountPoint}/users/user/.claude/projects`,
      scope,
      "linux",
      mountInfoPath,
    );
    assert.strictEqual(wslId, physicalSourceIdOf(scope, windowsPath));
  });

  it("gives no identity to native or shadowing Linux mounts, or without a desktop scope", async () => {
    const { mountPoint, mountInfoPath } = await drvfsFixture(
      (escaped) => `90 81 8:48 / ${escaped}/Users rw,relatime - ext4 /dev/sdd rw`,
    );
    const projects = `${mountPoint}/Users/User/.claude/projects`;
    assert.isUndefined(await readPhysicalSourceId(projects, scope, "linux", mountInfoPath));
    assert.isUndefined(await readPhysicalSourceId(dir, scope, "linux", mountInfoPath));
    assert.isUndefined(await readPhysicalSourceId(projects, undefined, "linux", mountInfoPath));
  });
});
