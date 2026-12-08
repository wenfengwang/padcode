// @effect-diagnostics nodeBuiltinImport:off - exercise the real byte reader.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";

import { grokUsageFormat } from "./grokTranscriptUsage.ts";
import {
  readTranscriptRecords as readWithDefaultThreshold,
  type TranscriptParsePosition,
} from "./usageTranscriptReader.ts";

const readTranscriptRecords = (path: string, position?: TranscriptParsePosition) =>
  readWithDefaultThreshold(path, grokUsageFormat, position, {
    streamingThresholdBytes: 256 * 1024,
  });

let dir: string;
beforeEach(async () => {
  dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "usage-stream-"));
});
afterEach(async () => {
  await NodeFSP.rm(dir, { recursive: true, force: true });
});

const content = '工具 output \\" usage token_count '.repeat(40_000);
const grok = {
  timestamp: 1785578400,
  params: {
    sessionId: "s1",
    _meta: { agentTimestampMs: 1785578400123 },
    update: {
      sessionUpdate: "turn_completed",
      prompt_id: "p1",
      usage: {
        inputTokens: 100,
        outputTokens: 99,
        costUsdTicks: 2500000000,
        modelUsage: {
          "grok-4.5-build": {
            inputTokens: 100,
            outputTokens: 99,
            cachedReadTokens: 20,
            cacheCreationTokens: 5,
            reasoningTokens: 10,
          },
        },
      },
    },
  },
};
const turn = (id = "p1", output = 99) => ({
  ...grok,
  params: {
    ...grok.params,
    update: {
      ...grok.params.update,
      prompt_id: id,
      content: [{ type: "tool_call", rawOutput: content }],
      usage: {
        ...grok.params.update.usage,
        outputTokens: output,
        modelUsage: {
          "grok-4.5-build": {
            ...grok.params.update.usage.modelUsage["grok-4.5-build"],
            outputTokens: output,
          },
        },
      },
    },
  },
});

async function scan(lines: readonly unknown[], name = "history") {
  const path = NodePath.join(dir, `${name}.jsonl`);
  await NodeFSP.writeFile(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  const result = await readTranscriptRecords(path);
  expect(result).not.toBeNull();
  return result!;
}

describe("large usage records", () => {
  it("matches ordinary records with large irrelevant fields in either order", async () => {
    const expected = await scan([grok], "small");
    for (const first of [true, false]) {
      const large = first ? { padding: content, ...grok } : { ...grok, padding: content };
      const actual = await scan([large]);
      expect(actual.records).toEqual(expected.records);
      expect(actual.position.state).toEqual(expected.position.state);
    }
  });

  it("preserves Grok model allocation, precise timestamp and prompt identity", async () => {
    const result = await scan([{ padding: content, ...grok }]);
    expect(result.records[0]).toMatchObject({
      timestampMs: 1785578400123,
      model: "grok-4.5-build",
      sessionId: "s1",
      totals: {
        uncachedInputTokens: 75,
        cachedInputTokens: 20,
        cacheCreationTokens: 5,
        outputTokens: 99,
        reasoningTokens: 10,
      },
      dedupeKey: "s1:p1:1785578400123:grok-4.5-build",
      reportedCostUsd: 0.25,
    });
  });

  it("does not count usage-looking text or nested objects inside tool output", async () => {
    const result = await scan([
      { padding: content, toolOutput: turn() },
      { padding: content, params: { content: JSON.stringify(turn()) } },
      {
        timestamp: grok.timestamp,
        params: { sessionId: "s1", update: { sessionUpdate: "agent_message", content: [turn()] } },
      },
    ]);
    expect(result.records).toEqual([]);
  });

  it("replays partial UTF-8 and JSON tails, commits exact CRLF offsets, and replaces the tail once", async () => {
    const path = NodePath.join(dir, "tail.jsonl");
    const first = JSON.stringify(turn("first", 5)) + "\r\n";
    const second = Buffer.from(JSON.stringify(turn("second", 7)));
    const split = second.lastIndexOf(Buffer.from("工具")) + 1;
    await NodeFSP.writeFile(path, Buffer.concat([Buffer.from(first), second.subarray(0, split)]));
    const partial = await readTranscriptRecords(path);
    expect(partial?.records.map((r) => r.totals.outputTokens)).toEqual([5]);
    expect(partial?.tailRecords).toEqual([]);
    expect(partial?.position.resumeOffset).toBe(Buffer.byteLength(first));
    await NodeFSP.appendFile(path, second.subarray(split));
    const complete = await readTranscriptRecords(path, partial!.position);
    expect(complete?.resumed).toBe(true);
    expect(complete?.records).toEqual([]);
    expect(complete?.tailRecords.map((r) => r.totals.outputTokens)).toEqual([7]);
    expect(complete?.position.resumeOffset).toBe(Buffer.byteLength(first));
    await NodeFSP.appendFile(path, "\r\n" + JSON.stringify(turn("third", 11)) + "\n");
    const appended = await readTranscriptRecords(path, complete!.position);
    expect(appended?.records.map((r) => r.totals.outputTokens)).toEqual([7, 11]);
    expect(appended?.tailRecords).toEqual([]);
    expect(appended?.position.resumeOffset).toBe((await NodeFSP.stat(path)).size);
    const full = await readTranscriptRecords(path);
    expect([...partial!.records, ...appended!.records]).toEqual(full?.records);
  });

  it("rejects malformed large lines without accepting partial usage or losing following lines", async () => {
    const valid = JSON.stringify(turn());
    const path = NodePath.join(dir, "broken.jsonl");
    await NodeFSP.writeFile(
      path,
      [valid + " junk", valid.slice(0, -1), valid + valid, JSON.stringify(turn("good", 7))].join(
        "\n",
      ) + "\n",
    );
    const result = await readTranscriptRecords(path);
    expect(result?.records.map((r) => r.totals.outputTokens)).toEqual([7]);
  });

  it("matches JSON.parse for reordered and escaped keys, duplicate fields, arrays and unknown key names", async () => {
    const path = NodePath.join(dir, "odd.jsonl");
    const small = JSON.stringify(grok);
    const variants = [
      small.replace('"params":', '"par\\u0061ms":'),
      small.replace('"costUsdTicks":2500000000', '"costUsdTicks":5,"costUsdTicks":2500000000'),
      small.replace(
        '"sessionUpdate":"turn_completed"',
        '"sessionUpdate":"user","sessionUpdate":"turn_completed"',
      ),
      small.replace('"params":', '"__proto__":{"params":{}},"params":'),
      small.replace('"params":', '"params.update":{"usage":{"outputTokens":1234}},"params":'),
    ];
    for (const line of variants) {
      await NodeFSP.writeFile(path, line + "\n");
      const expected = await readTranscriptRecords(path);
      await NodeFSP.writeFile(
        path,
        '{"padding":' + JSON.stringify(content) + "," + line.slice(1) + "\n",
      );
      const actual = await readTranscriptRecords(path);
      expect(actual?.records).toEqual(expected?.records);
    }
  });
  it("reads usage after deeply nested discarded tool content", async () => {
    const path = NodePath.join(dir, "deep.jsonl");
    const record = JSON.stringify(turn());
    const nested = "[".repeat(300) + "0" + "]".repeat(300);
    await NodeFSP.writeFile(path, '{"toolOutput":' + nested + "," + record.slice(1) + "\n");
    const result = await readTranscriptRecords(path);
    expect(result?.records[0]?.totals.outputTokens).toBe(99);
  });

  it("keeps JSON number semantics for non-finite values without serializing them into null", async () => {
    const path = NodePath.join(dir, "numbers.jsonl");
    const record = JSON.stringify(turn()).replace(
      '"costUsdTicks":2500000000',
      '"costUsdTicks":1e400',
    );
    await NodeFSP.writeFile(path, record + "\n");
    const result = await readTranscriptRecords(path);
    expect(result?.records[0]?.reportedCostUsd).toBeNull();
    expect(result?.records[0]?.totals.outputTokens).toBe(99);
  });
});
