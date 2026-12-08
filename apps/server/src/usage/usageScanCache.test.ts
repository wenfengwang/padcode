import { describe, expect, it } from "@effect/vitest";

import {
  decodeScanCache,
  makeScanCacheWriter,
  type CachedFile,
  type ScanCache,
} from "./usageScanCache.ts";
import type { UsageRecord } from "@t3tools/provider-core/server/usage";

import { grokUsageFormat } from "./grokTranscriptUsage.ts";

const parse = (parts: Iterable<string>) => JSON.parse([...parts].join(""));
const FORMATS = new Map([["grok", grokUsageFormat]] as const);

function record(overrides: Partial<UsageRecord> = {}): UsageRecord {
  return {
    provider: "grok",
    timestampMs: 1_786_000_000_000,
    model: "grok-4.5",
    sessionId: "session-a",
    totals: {
      uncachedInputTokens: 2,
      cachedInputTokens: 1000,
      cacheCreationTokens: 10,
      outputTokens: 50,
      reasoningTokens: 0,
    },
    reportedCostUsd: null,
    speed: "standard",
    dedupeKey: "msg_1:",
    ...overrides,
  };
}

function position(overrides: Partial<CachedFile["position"]> = {}): CachedFile["position"] {
  return {
    resumeOffset: 120,
    guardLength: 64,
    guardHash: 0xdeadbeef,
    state: null,
    ...overrides,
  };
}

function cacheWith(entries: readonly [string, number, readonly UsageRecord[]][]): ScanCache {
  const cache: ScanCache = new Map();
  for (const [path, mtimeMs, records] of entries) {
    cache.set(path, {
      size: records.length * 10,
      mtimeMs,
      provider: "grok",
      records,
      tailRecords: [],
      malformedRecords: [],
      position: position(),
    });
  }
  return cache;
}

describe("scan cache round trip", () => {
  it.each(["s:p:grok-4.5", "s:p:1786000000000:grok-4.5"])(
    "re-parses v16 Grok transcripts with key %s",
    (dedupeKey) => {
      const original = cacheWith([
        ["/grok/updates.jsonl", 100, [record({ provider: "grok", model: "grok-4.5", dedupeKey })]],
      ]);
      original.set("/grok/updates.jsonl", {
        ...original.get("/grok/updates.jsonl")!,
        provider: "grok",
      });
      const encoded = parse(makeScanCacheWriter()(original, {}));
      const restored = decodeScanCache({ ...encoded, version: 16 }, FORMATS);
      expect(restored.get("/grok/updates.jsonl")).toEqual({
        ...original.get("/grok/updates.jsonl"),
        size: -1,
        position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
        records: [
          record({ provider: "grok", model: "grok-4.5", dedupeKey: "s:p:1786000000000:grok-4.5" }),
        ],
      });
    },
  );

  it.each([6, 7, 8, 9, 10, 11, 12])(
    "retains v%i Grok records and re-parses their transcripts",
    (version) => {
      const original = cacheWith([["/grok/session.jsonl", 100, [record()]]]);
      const encoded = parse(makeScanCacheWriter()(original, {}));
      const restored = decodeScanCache({ ...encoded, version }, FORMATS);
      expect(restored.get("/grok/session.jsonl")).toEqual({
        ...original.get("/grok/session.jsonl"),
        size: -1,
        position: { resumeOffset: 0, guardLength: 0, guardHash: 0, state: null },
      });
    },
  );

  it("rewrites only changed entries and still restores the whole cache", () => {
    const write = makeScanCacheWriter();
    const cache = cacheWith([
      ["/a.jsonl", 100, [record()]],
      ["/b.jsonl", 200, [record({ sessionId: "session-b" })]],
    ]);
    cache.set("/b.jsonl", { ...cache.get("/b.jsonl")!, malformedRecords: [1, 2] });
    const sources = { "grok\u0000/sessions": { dir: "/sessions", volumeId: "1:2" } };
    expect(decodeScanCache(parse(write(cache, { sources })), FORMATS)).toEqual(cache);

    cache.set("/b.jsonl", {
      ...cache.get("/b.jsonl")!,
      size: 30,
      malformedRecords: [1, 2, 3, 4],
      records: [record({ sessionId: "session-c", model: "grok-4.5-fast", dedupeKey: "msg_3:" })],
    });
    const document = parse(write(cache, { sources }));
    expect(decodeScanCache(document, FORMATS)).toEqual(cache);
    expect(document.sources).toEqual(sources);
  });

  it("treats a corrupt or foreign document as an empty cache", () => {
    expect(decodeScanCache(null, FORMATS).size).toBe(0);
    expect(decodeScanCache("nonsense", FORMATS).size).toBe(0);
    expect(
      decodeScanCache({ version: 999, models: [], sessions: [], files: {} }, FORMATS).size,
    ).toBe(0);
  });

  it("skips malformed file entries but keeps good ones", () => {
    const encoded = parse(makeScanCacheWriter()(cacheWith([["/good.jsonl", 100, [record()]]]), {}));
    const withJunk = {
      ...encoded,
      files: { ...encoded.files, "/bad.jsonl": { s: "nope", m: 1, p: "grok", r: [] } },
    };

    const restored = decodeScanCache(JSON.parse(JSON.stringify(withJunk)), FORMATS);
    expect([...restored.keys()]).toEqual(["/good.jsonl"]);
  });

  it("drops the whole entry when any row is corrupt, forcing a cold re-parse", () => {
    const encoded = parse(
      makeScanCacheWriter()(
        cacheWith([["/a.jsonl", 100, [record(), record({ dedupeKey: "msg_2:" })]]]),
        {},
      ),
    );
    const rows = encoded.files["/a.jsonl"]!.r;
    const poisoned = {
      ...encoded,
      files: {
        "/a.jsonl": {
          ...encoded.files["/a.jsonl"]!,
          r: [rows[0]!, [...rows[1]!.slice(0, 3), "not-a-number", ...rows[1]!.slice(4)]],
        },
      },
    };

    const restored = decodeScanCache(JSON.parse(JSON.stringify(poisoned)), FORMATS);
    expect(restored.has("/a.jsonl")).toBe(false);
  });
});
