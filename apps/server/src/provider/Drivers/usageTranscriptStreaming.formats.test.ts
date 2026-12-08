// @effect-diagnostics nodeBuiltinImport:off - exercise the real byte reader.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";

import { TEST_FORMATS } from "./usageTestFormats.ts";
import {
  readTranscriptRecords as readWithDefaultThreshold,
  type TranscriptParsePosition,
} from "../../usage/usageTranscriptReader.ts";

const readTranscriptRecords = (
  path: string,
  provider: keyof typeof TEST_FORMATS,
  position?: TranscriptParsePosition,
) =>
  readWithDefaultThreshold(path, TEST_FORMATS[provider], position, {
    streamingThresholdBytes: 256 * 1024,
  });

let dir: string;
beforeEach(async () => {
  dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "usage-stream-"));
});
afterEach(async () => {
  await NodeFSP.rm(dir, { recursive: true, force: true });
});

const timestamp = "2026-08-01T10:00:00Z";
const content = '工具 output \\" usage token_count '.repeat(40_000);
const claude = (id = "m1", output = 99) => ({
  type: "assistant",
  timestamp,
  sessionId: "s1",
  requestId: `r-${id}`,
  costUSD: 0.25,
  message: {
    content: [{ type: "tool_use", input: { text: content } }],
    id,
    model: "claude-fable-5",
    usage: {
      input_tokens: 100,
      output_tokens: output,
      cache_read_input_tokens: 20,
      cache_creation_input_tokens: 5,
      speed: "fast",
    },
  },
});
const codex = [
  { type: "session_meta", timestamp, payload: { id: "s1", model_provider: "openai" } },
  { type: "turn_context", timestamp, payload: { model: "gpt-5.6-sol", turn_id: "initial-turn" } },
  {
    type: "event_msg",
    timestamp,
    payload: {
      type: "token_count",
      info: {
        last_token_usage: {
          input_tokens: 100,
          output_tokens: 99,
          cached_input_tokens: 20,
          cache_write_input_tokens: 5,
          reasoning_output_tokens: 10,
        },
      },
    },
  },
];
async function scan(
  lines: readonly unknown[],
  provider: keyof typeof TEST_FORMATS,
  name = "history",
) {
  const path = NodePath.join(dir, `${name}.jsonl`);
  await NodeFSP.writeFile(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
  const result = await readTranscriptRecords(path, provider);
  expect(result).not.toBeNull();
  return result!;
}

describe("large usage records", () => {
  it("keeps usage after large Claude tool input, including fast-mode cost and dedupe metadata", async () => {
    const result = await scan([claude()], "claude");
    expect(result.records).toEqual([
      {
        provider: "claude",
        timestampMs: Date.parse(timestamp),
        sessionId: "s1",
        model: "claude-fable-5",
        totals: {
          uncachedInputTokens: 100,
          outputTokens: 99,
          cachedInputTokens: 20,
          cacheCreationTokens: 5,
          reasoningTokens: 0,
        },
        reportedCostUsd: 0.25,
        speed: "fast",
        dedupeKey: "m1:r-m1",
      },
    ]);
  });

  it.each(["claude", "codex"] as const)(
    "matches ordinary %s records with large irrelevant fields in either order",
    async (provider) => {
      const small =
        provider === "codex"
          ? codex
          : [{ ...claude(), message: { ...claude().message, content: [] } }];
      const expected = await scan(small, provider, "small");
      for (const first of [true, false]) {
        const large = small.map((record) =>
          first ? { padding: content, ...record } : { ...record, padding: content },
        );
        const actual = await scan(large, provider);
        expect(actual.records).toEqual(expected.records);
        expect(actual.position.state).toEqual(expected.position.state);
      }
    },
  );

  it("preserves Codex model switches and duplicate suppression across streaming resumes", async () => {
    const path = NodePath.join(dir, "history.jsonl");
    const first = await scan(
      codex.map((record) => ({ padding: "x".repeat(9 * 1024 * 1024), ...record })),
      "codex",
    );
    expect(first.records[0]).toMatchObject({
      sessionId: "s1",
      model: "gpt-5.6-sol",
      unresolvedServiceTierTurnId: "initial-turn",
    });
    await NodeFSP.appendFile(
      path,
      [
        { padding: content, ...codex[2] },
        { type: "turn_context", payload: { padding: content, model: "gpt-6" } },
        {
          type: "event_msg",
          timestamp,
          payload: {
            type: "token_count",
            padding: content,
            info: { last_token_usage: { input_tokens: 200, output_tokens: 101 } },
          },
        },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n") + "\n",
    );
    const result = await readTranscriptRecords(path, "codex", first.position);
    expect(result?.resumed).toBe(true);
    expect(result?.records).toHaveLength(1);
    expect(result?.records[0]).toMatchObject({
      model: "gpt-6",
      sessionId: "s1",
      totals: { outputTokens: 101 },
    });
    expect(result?.records[0]).not.toHaveProperty("unresolvedServiceTierTurnId");
    const full = await readTranscriptRecords(path, "codex");
    expect([...first.records, ...result!.records]).toEqual(full?.records);
  });

  it.each(["forked_from_id", "source"])(
    "preserves Codex fork-copy suppression from %s",
    async (field) => {
      const fork =
        field === "source"
          ? { source: { subagent: { thread_spawn: { parent_thread_id: "parent" } } } }
          : { forked_from_id: "parent" };
      const lines = [
        { type: "session_meta", timestamp, payload: { padding: content, id: "child", ...fork } },
        codex[1],
        codex[2],
        {
          ...codex[2],
          timestamp: "2026-08-01T10:00:05Z",
          payload: {
            type: "token_count",
            info: { last_token_usage: { input_tokens: 100, output_tokens: 101 } },
          },
        },
      ];
      const result = await scan(lines, "codex");
      expect(result.records).toHaveLength(1);
      expect(result.records[0]).toMatchObject({
        sessionId: "child",
        totals: { outputTokens: 101 },
      });
    },
  );
});
