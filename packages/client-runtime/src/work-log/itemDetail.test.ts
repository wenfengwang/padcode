import { describe, expect, it } from "vite-plus/test";
import {
  EnvironmentId,
  ProviderDriverKind,
  ThreadId,
  TurnItemId,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH, toolOutputImages } from "@t3tools/shared/toolOutput";

import {
  isJsonToolText,
  threadReadTarget,
  toolArgumentLanguage,
  toolCallLines,
  turnItemHasDetail,
  turnItemOutputText,
  toolOutputImageUrls,
  turnItemOutputView,
} from "./itemDetail.ts";

const imageBlocks = (item: OrchestrationV2TurnItem) =>
  item.type === "dynamic_tool" ? toolOutputImages(item.output) : [];

describe("isJsonToolText", () => {
  it.each([
    ['{"screenshot":{"mimeType":"image/png"}}', true],
    ['[{"threadId":"thread-1"}]', true],
    ['{\n\n  "status": "completed"\n}', true],
    ['{\n  "count": 1\n}\n\n{\n  "count": 2\n}', true],
    ['{"id":1}\n{"id":2}', true],
    ['{"id":1}\n{"id":-9007199254740993}', true],
    ["false", true],
    ["null", true],
    ["42", true],
    ['"completed"', true],
    ['{"partial":', false],
    ['{"count":1}\n\nFinished.', false],
    ['{"count":1}\nFinished.', false],
    ['{"id":1}\n{"id":', false],
    ["1\n2\n3", false],
    ["No output.", false],
    ["", false],
  ] as const)("classifies %j as JSON: %s", (text, expected) => {
    expect(isJsonToolText(text)).toBe(expected);
  });
});

it("highlights the code argument of OpenCode's execute tool", () => {
  const code = "const answer: number = 42;";
  const codeArgument = { key: "code", text: code, inlineJson: false };
  const tool = {
    toolName: "execute",
    nativeItemRef: {
      driver: ProviderDriverKind.make("opencode"),
      nativeId: "call-execute",
      strength: "strong" as const,
    },
  };
  expect(toolArgumentLanguage(codeArgument, tool)).toBe("typescript");
  expect(toolArgumentLanguage(codeArgument, { ...tool, nativeItemRef: null })).toBeNull();
  expect(toolArgumentLanguage({ ...codeArgument, key: "description" }, tool)).toBeNull();
});

it("highlights JSON scalars inline and keeps structured JSON in blocks", () => {
  const { args } = toolCallLines({
    args: {
      limit: 100,
      includeSubagents: true,
      dryRun: false,
      cursor: null,
      query: "100",
      label: "",
      options: { dryRun: false },
      paths: ["README.md"],
    },
  });
  expect(
    args?.map((arg) => [arg.key, arg.text, arg.inlineJson, toolArgumentLanguage(arg)]),
  ).toEqual([
    ["limit", "100", true, "json"],
    ["includeSubagents", "true", true, "json"],
    ["dryRun", "false", true, "json"],
    ["cursor", "null", true, "json"],
    ["query", "100", false, null],
    ["label", '""', false, null],
    ["options", '{"dryRun":false}', false, "json"],
    ["paths", '["README.md"]', false, "json"],
  ]);
});

function toolItem(output: unknown): OrchestrationV2TurnItem {
  return {
    id: TurnItemId.make("images"),
    threadId: ThreadId.make("thread"),
    runId: null,
    nodeId: null,
    providerThreadId: null,
    providerTurnId: null,
    nativeItemRef: null,
    parentItemId: null,
    ordinal: 1,
    status: "completed",
    title: null,
    startedAt: null,
    completedAt: null,
    updatedAt: DateTime.makeUnsafe("2026-10-01T00:00:00Z"),
    type: "dynamic_tool",
    toolName: "screenshots",
    input: {},
    output,
  };
}

it("uses a thread read's saved link and keeps unfinished calls in their requested environment", () => {
  const source = EnvironmentId.make("source");
  const remote = EnvironmentId.make("remote");
  const threadId = ThreadId.make("task(1)");
  const read = {
    ...toolItem(undefined),
    type: "dynamic_tool",
    toolName: "mcp__t3-code__t3_thread_read",
    input: { args: { threadId, environmentId: remote } },
  } as Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;
  expect(threadReadTarget(read, source)).toEqual({
    ref: { threadId, environmentId: remote },
    title: null,
  });
  expect(
    threadReadTarget(
      {
        ...read,
        input: { threadId },
        output: {
          thread: {
            threadId,
            title: "Saved title",
            link: "[Saved title](<t3-thread://v2/remote/task(1)>)",
          },
        },
      },
      source,
    ),
  ).toEqual({ ref: { threadId, environmentId: remote }, title: "Saved title" });
});

it("opens a tool call without arguments that returned text or an image", () => {
  expect(turnItemHasDetail(toolItem(undefined))).toBe(false);
  expect(turnItemHasDetail(toolItem([{ type: "text", text: "  " }]))).toBe(false);
  expect(turnItemHasDetail(toolItem([{ type: "text", text: "Saved" }]))).toBe(true);
  expect(
    turnItemHasDetail(toolItem([{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }])),
  ).toBe(true);
});

describe("tool image output parsing", () => {
  it.each(["image-only", "summary", "json"] as const)(
    "keeps structured fields beside %s content",
    (shape) => {
      const content = [
        { type: "image", mimeType: "image/png" },
        ...(shape === "image-only"
          ? []
          : [{ type: "text", text: shape === "summary" ? "Sunny" : '{"temp":21}' }]),
      ];
      for (const structuredContent of [
        { temp: 21 },
        { type: "text", text: "Sunny", temp: 21 },
        { content: [{ type: "text", text: "Sunny" }], temp: 21 },
      ]) {
        const item = toolItem({ structuredContent, content });
        expect(turnItemOutputText(item)).toBe(JSON.stringify(structuredContent, null, 2));
        expect(imageBlocks(item)).toHaveLength(1);
      }
      for (const structuredContent of [null, {}, [], "", undefined]) {
        expect(turnItemOutputText(toolItem({ structuredContent, content }))).toBe(
          shape === "image-only" ? null : shape === "summary" ? "Sunny" : '{\n  "temp": 21\n}',
        );
        expect(
          turnItemOutputText(
            toolItem({ structuredContent, content: [{ type: "text", text: "   " }] }),
          ),
        ).toBeNull();
      }
      const unrecognized = {
        structuredContent: null,
        content: [{ type: "audio", data: "abc" }],
      };
      expect(turnItemOutputText(toolItem(unrecognized))).toBe(
        JSON.stringify(unrecognized, null, 2),
      );
      expect(
        turnItemOutputText(
          toolItem({
            content: [{ type: "text", text: "File contents" }],
            structuredContent: { path: "read.ts", ready: true },
          }),
        ),
      ).toBe("File contents");
    },
  );
  it.each(["array", "content", "structured"] as const)(
    "keeps markers for images beyond the served positions in %s output",
    (shape) => {
      // Detail responses retain image metadata after the server strips image bytes.
      const image = { type: "image", mimeType: "image/png" };
      const blocks = Array.from({ length: 8 }, () => ({ ...image }));
      const wrap = (content: unknown[]) =>
        shape === "array"
          ? content
          : shape === "structured"
            ? { content, structuredContent: { temp: 21 } }
            : { content };
      const withinLimit = toolItem(wrap(blocks));
      expect(turnItemOutputText(withinLimit)).toBe(
        shape === "structured" ? '{\n  "temp": 21\n}' : null,
      );
      expect(imageBlocks(withinLimit)).toHaveLength(8);

      const overflow = toolItem(
        wrap([
          ...blocks,
          { type: "text", text: "Two additional screenshots:" },
          { ...image, sizeBytes: 100 },
          { type: "image", source: { type: "base64", media_type: "image/jpeg" } },
        ]),
      );
      expect(imageBlocks(overflow)).toHaveLength(8);
      expect(turnItemOutputText(overflow)).toBe(
        (shape === "structured" ? '{\n  "temp": 21\n}' : "Two additional screenshots:") +
          "\n[image]\n[image]",
      );
    },
  );
});

describe("tool text output formatting", () => {
  it("shows a Claude MCP result's JSON text once when the envelope includes metadata", () => {
    const payload = { projects: [{ id: "project-1", title: "Example" }], nextCursor: 20 };
    const output = {
      content: JSON.stringify(payload),
      _meta: { "io.modelcontextprotocol/serverInfo": { name: "T3 Code", version: "0.1.14" } },
      structuredContent: payload,
    };
    expect(turnItemOutputText(toolItem(output))).toBe(JSON.stringify(payload, null, 2));
  });

  it.each([
    '{"id":1234567890123456789,"name":"x"}',
    '{"id":1}\n{"id":-9007199254740993}',
    '{"id":9.007199254740993e15}',
    '{"id":1e309}',
    '{"ratio":1e-400}',
    '{"price":123456789012345.6789}',
    '{"ratio":0.1234567890123456789}',
    '{"reading":-0}',
    '{"reading":-0.0e9}',
  ])("keeps %j as returned when parsing would change a number", (text) => {
    expect(turnItemOutputText(toolItem({ content: [{ type: "text", text }] }))).toBe(text);
  });

  it.each([
    '{"port":80,"port":443}',
    '{"server":{"port":80,"p\\u006frt":443}}',
    '{"id":1}\n{"id":2,"id":3}',
  ])("keeps %j as returned when an object repeats a key", (text) => {
    expect(turnItemOutputText(toolItem({ content: [{ type: "text", text }] }))).toBe(text);
  });

  it.each(['{"total":2,"1":"a","0":"b"}', '{"10":1,"9":2}'])(
    "keeps %j as returned when stringifying would reorder its keys",
    (text) => {
      expect(turnItemOutputText(toolItem({ content: [{ type: "text", text }] }))).toBe(text);
    },
  );

  it.each([
    '{"id":42,"note":"12345678901234567890"}',
    '[{"port":80},{"port":443,"note":"port"}]',
    '{"price":1.50,"rate":25e-1}',
    '{"ratio":0.00e-400}',
    '{"2":1,"10":2,"a":3}',
  ])("still pretty-prints %j", (text) => {
    expect(turnItemOutputText(toolItem({ content: [{ type: "text", text }] }))).toBe(
      JSON.stringify(JSON.parse(text), null, 2),
    );
  });
});

describe("ACP tool call content output", () => {
  it("shows the text of ACP content entries, not their JSON", () => {
    // ACP agents report a tool's result as content entries; the adapter stores them when no rawOutput is sent.
    const output = [
      { type: "content", content: { type: "text", text: "Cloud config is up to date." } },
      { type: "content", content: { type: "text", text: "2 profiles loaded." } },
    ];
    expect(turnItemOutputText(toolItem(output))).toBe(
      "Cloud config is up to date.\n2 profiles loaded.",
    );
  });
});

describe("MCP app tool output", () => {
  it("shows the tool result, not the app wrapper", () => {
    const text = "Notice\nview\tcount\n/home\t42";
    const item = toolItem({
      t3McpApp: {
        attachmentId: "app-html",
        server: "repro",
        tool: "aggregate_rum_events",
        resourceUri: "ui://repro/dataviz",
      },
      result: { content: [{ type: "text", text }] },
    });
    expect(turnItemOutputText(item)).toBe(text);
  });

  it("reads a result with metadata and marks images it cannot preview", () => {
    const item = toolItem({
      t3McpApp: {
        attachmentId: "app-html",
        server: "repro",
        tool: "chart",
        resourceUri: "ui://repro/chart",
      },
      result: {
        content: [
          { type: "text", text: "chart" },
          { type: "image", mimeType: "image/png", data: "iVBORw0KGgo=" },
        ],
        _meta: { "ui/resourceUri": "ui://repro/chart" },
      },
    });
    expect(turnItemOutputText(item)).toBe("chart\n[image]");

    const bounded = toolItem({
      t3McpApp: {
        attachmentId: "app-html",
        server: "repro",
        tool: "chart",
        resourceUri: "ui://repro/chart",
      },
      result: [
        { type: "text", text: "chart" },
        { type: "image", mimeType: "image/png" },
      ],
    });
    expect(turnItemOutputText(bounded)).toBe("chart\n[image]");
  });
});

describe("file search output text", () => {
  function searchItem(
    results: Extract<OrchestrationV2TurnItem, { type: "file_search" }>["results"],
    status: OrchestrationV2TurnItem["status"] = "completed",
  ): OrchestrationV2TurnItem {
    const {
      toolName: _toolName,
      input: _input,
      output: _output,
      ...base
    } = toolItem(null) as Extract<OrchestrationV2TurnItem, { type: "dynamic_tool" }>;
    return { ...base, type: "file_search", pattern: "needle", status, results };
  }

  it("prints matches under one heading per file", () => {
    expect(
      turnItemOutputText(
        searchItem([
          { fileName: "src/one.ts", line: 2, preview: "  const needle = 1;" },
          { fileName: "src/two.ts", line: 7, column: 3, preview: "needle()" },
          { fileName: "src/one.ts", line: 9, preview: "return needle;" },
        ]),
      ),
    ).toBe("src/one.ts\n2:   const needle = 1;\n9: return needle;\n\nsrc/two.ts\n7:3: needle()");
  });

  it("keeps a plain file list one path per line", () => {
    expect(turnItemOutputText(searchItem([{ fileName: "a.ts" }, { fileName: "b.ts" }]))).toBe(
      "a.ts\nb.ts",
    );
  });

  const ripgrepError =
    "rg: src/cycle: Too many levels of symbolic links (os error 62)\nrg: src/missing: No such file or directory (os error 2)";
  it.each([
    [JSON.stringify({ message: ripgrepError }), ripgrepError],
    [JSON.stringify({ message: "Timed out after 25s" }), "Timed out after 25s"],
    [ripgrepError, ripgrepError],
    ['{"message":"Search failed","code":"EACCES"}', '{"message":"Search failed","code":"EACCES"}'],
  ])("renders a failed search diagnostic as text", (preview, expected) => {
    expect(turnItemOutputText(searchItem([{ fileName: "src", preview }], "failed"))).toBe(expected);
  });

  it("keeps a numbered match from a failed search", () => {
    expect(
      turnItemOutputText(
        searchItem([{ fileName: "src/a.ts", line: 3, preview: "needle" }], "failed"),
      ),
    ).toBe("src/a.ts\n3: needle");
  });
});

describe("turnItemOutputView", () => {
  const own = toolItem({
    content: [
      { type: "text", text: "Took a screenshot" },
      { type: "image", mimeType: "image/png", data: "AAAA" },
    ],
  });
  const idle = { item: undefined, pending: false, error: null };

  it("shows a row's own output when it fetches no detail", () => {
    expect(turnItemOutputView({ item: own, fetches: false, detail: idle })).toEqual({
      item: own,
      fetched: false,
      text: "Took a screenshot",
      images: [
        {
          index: 0,
          url: "data:image/png;base64,AAAA",
          mimeType: "image/png",
          fileName: "screenshots-images.png",
        },
      ],
      pending: false,
      unavailable: false,
      error: null,
    });
  });

  it("keeps the row's own output while its detail loads or fails, then shows the detail", () => {
    expect(
      turnItemOutputView({ item: own, fetches: true, detail: { ...idle, pending: true } }),
    ).toMatchObject({ item: own, fetched: false, pending: true, images: [{ index: 0 }] });
    expect(
      turnItemOutputView({ item: own, fetches: true, detail: { ...idle, error: "offline" } }),
    ).toMatchObject({ item: own, error: "offline", text: "Took a screenshot" });
    expect(
      turnItemOutputView({ item: own, fetches: true, detail: { ...idle, item: null } }),
    ).toMatchObject({ unavailable: true, fetched: false });

    const detail = toolItem({ content: [{ type: "text", text: "Full output" }] });
    expect(
      turnItemOutputView({ item: own, fetches: true, detail: { ...idle, item: detail } }),
    ).toMatchObject({ item: detail, fetched: true, text: "Full output", images: [] });
  });

  it("ignores a detail of another item kind", () => {
    const other = { ...own, type: "reasoning", text: "thinking" } as OrchestrationV2TurnItem;
    expect(
      turnItemOutputView({ item: own, fetches: true, detail: { ...idle, item: other } }),
    ).toMatchObject({ item: own, fetched: false });
  });
});

describe("toolOutputImageUrls", () => {
  it("builds each tool image's URL and save name once and skips oversized data", () => {
    const item = {
      ...toolItem({
        content: [
          { type: "image", mimeType: "image/png", data: "AAAA" },
          {
            type: "image",
            mimeType: "image/png",
            data: "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4),
          },
          { type: "image", mimeType: "image/jpeg", data: "BBBB" },
        ],
      }),
      id: TurnItemId.make("itm_1"),
    } as OrchestrationV2TurnItem;
    const urls = toolOutputImageUrls(item);
    expect(urls).toEqual([
      {
        index: 0,
        url: "data:image/png;base64,AAAA",
        mimeType: "image/png",
        fileName: "screenshots-itm_1-1.png",
      },
      {
        index: 2,
        url: "data:image/jpeg;base64,BBBB",
        mimeType: "image/jpeg",
        fileName: "screenshots-itm_1-3.jpg",
      },
    ]);
    expect(toolOutputImageUrls(item)).toBe(urls);
  });

  it("names two calls of one tool apart and numbers no single image", () => {
    const call = (id: string) =>
      ({
        ...toolItem([{ type: "image", mimeType: "image/webp", data: "CC" }]),
        id: TurnItemId.make(id),
      }) as OrchestrationV2TurnItem;
    expect(
      [call("itm_a"), call("itm_b")].map((item) => toolOutputImageUrls(item)[0]?.fileName),
    ).toEqual(["screenshots-itm_a.webp", "screenshots-itm_b.webp"]);
  });
});
