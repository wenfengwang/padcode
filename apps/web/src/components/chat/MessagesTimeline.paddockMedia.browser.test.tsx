import type { Item, TurnHead } from "@paddockai/client";
import { paddockVisibleTurnItems } from "@t3tools/client-runtime/paddock-timeline";
import { ComposerContextId, EnvironmentId, MessageId } from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
import { createRef, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";

import { render } from "../../../test/render";
import { deriveTimelineEntriesFromVisibleTurnItems } from "../../session-logic";
import { MessagesTimeline } from "./MessagesTimeline";

const reads = vi.hoisted(() => [] as Array<{ sessionId: string; messageId: string; name: string }>);
const BYTES = vi.hoisted(() => {
  const samples = 8;
  const wav = new DataView(new ArrayBuffer(44 + samples));
  [..."RIFF"].forEach((char, index) => wav.setUint8(index, char.charCodeAt(0)));
  wav.setUint32(4, 36 + samples, true);
  [..."WAVEfmt "].forEach((char, index) => wav.setUint8(8 + index, char.charCodeAt(0)));
  wav.setUint32(16, 16, true);
  wav.setUint16(20, 1, true);
  wav.setUint16(22, 1, true);
  wav.setUint32(24, 8000, true);
  wav.setUint32(28, 8000, true);
  wav.setUint16(32, 1, true);
  wav.setUint16(34, 8, true);
  [..."data"].forEach((char, index) => wav.setUint8(36 + index, char.charCodeAt(0)));
  wav.setUint32(40, samples, true);
  for (let index = 0; index < samples; index += 1) wav.setUint8(44 + index, 128);
  return {
    "clip.mp4": new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]),
    "note.wav": new Uint8Array(wav.buffer),
    "logo.svg": new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"><rect width="4" height="4"/></svg>',
    ),
  };
});

vi.mock(import("~/state/paddockClient"), async (original) => ({
  ...(await original()),
  readPaddockClient: () =>
    ({
      agent: () => ({ get: async () => ({ sandbox: { state: "awake" } }) }),
      session: (sessionId: string) => ({
        readAttachment: async (
          messageId: string,
          name: keyof typeof BYTES,
          p: { range: { start: number; end: number } },
        ) => {
          reads.push({ sessionId, messageId, name });
          const data = BYTES[name].slice(p.range.start, p.range.end + 1);
          return { data, size: BYTES[name].length, range: p.range };
        },
      }),
    }) as never,
}));
vi.mock(import("~/state/agentFiles"), async (original) => ({
  ...(await original()),
  useAgentFilesAccess: () => ({
    canReadFiles: true,
    canWriteFiles: true,
    canOperateThreads: true,
    canUseTerminal: true,
    canReadUsage: true,
    isPending: false,
    error: null,
  }),
  readAgentFilesAccess: () => true,
}));

const ENVIRONMENT_ID = EnvironmentId.make("agt_media");
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const stamp = { occurredAt: "2026-12-15T10:00:00.000Z", recordedAt: "2026-12-15T10:00:00.000Z" };
const base = { threadId: "main", turnId: "trn_1", at: stamp };
const turn = {
  id: "trn_1",
  threadId: "main",
  generation: 1,
  index: 1,
  origin: "user",
  triggers: null,
  harnessTurnId: null,
  state: "running",
  reason: null,
  error: null,
  stats: null,
  results: [],
  stoppedBy: null,
  startedAt: stamp,
  endedAt: null,
  position: "0000000001",
} as TurnHead;

function attachment(name: keyof typeof BYTES, mediaType: string) {
  return {
    name,
    path: `/home/user/workspace/.paddock/attachments/msg_in/${name}`,
    mediaType,
    size: BYTES[name].length,
    sha256: "0".repeat(64),
    delivery: "file",
  };
}

const items = [
  {
    ...base,
    id: "msg_in",
    position: "0000000002",
    kind: "input",
    message: {
      kind: "user.text",
      text: "Here is the clip and a note",
      target: null,
      reason: null,
      metadata: {},
    },
    actor: { kind: "user", id: "usr_1", name: null },
    state: "accepted",
    queuedDuringTurn: null,
    attachments: [attachment("clip.mp4", "video/mp4"), attachment("note.wav", "audio/wav")],
  },
  {
    ...base,
    id: "msg_tool",
    position: "0000000003",
    kind: "tool_call",
    tool: "mcp",
    rawName: "mcp__playwright__browser_take_screenshot",
    input: {},
    state: "done",
    result: {
      messageId: "msg_out",
      output: [
        { type: "text", text: "Took the screenshot" },
        { type: "image", data: PNG, mimeType: "image/png" },
      ],
      isError: false,
      at: stamp,
    },
    progress: null,
    spawnedThreadId: null,
    continuedThreadId: null,
  },
] as unknown as Item[];

type TimelineProps = ComponentProps<typeof MessagesTimeline>;

function sessionEntries(sessionItems: Item[]) {
  return deriveTimelineEntriesFromVisibleTurnItems({
    visibleTurnItems: paddockVisibleTurnItems({
      sessionId: "ses_media",
      nodes: [
        { kind: "turn", turn, entries: sessionItems.map((item) => ({ kind: "item", item })) },
      ],
      threads: new Map(),
      tasks: new Map(),
    }),
    optimisticMessages: [],
  }) as TimelineProps["timelineEntries"];
}

function renderSession({
  timelineEntries = sessionEntries(items),
  threadId = "ses_media",
  onImageExpand = () => {},
}: {
  readonly timelineEntries?: TimelineProps["timelineEntries"];
  readonly threadId?: string;
  readonly onImageExpand?: TimelineProps["onImageExpand"];
} = {}) {
  const container = document.createElement("div");
  container.style.cssText = "height: 1200px; width: 900px; display: flex; flex-direction: column;";
  return render(
    <MessagesTimeline
      timelineEntries={timelineEntries}
      isWorking
      listRef={createRef()}
      latestRun={null}
      turnDiffSummaries={[]}
      runs={[]}
      routeThreadKey={`${ENVIRONMENT_ID}:${threadId}`}
      onOpenThread={() => {}}
      onForkFromRun={async () => {}}
      supportsConversationRollback={false}
      onRevertToTurnCount={() => {}}
      isRevertingCheckpoint={false}
      onImageExpand={onImageExpand}
      activeThreadEnvironmentId={ENVIRONMENT_ID}
      markdownCwd={undefined}
      resolvedTheme="light"
      timestampFormat="locale"
      workspaceRoot={undefined}
      anchorMessageId={null}
      onAnchorReady={() => {}}
      onAnchorSizeChanged={() => {}}
      contentInsetEndAdjustment={0}
      emptyPlaceholderInset={0}
      liveFollowEnabled
      onIsAtEndChange={() => {}}
    />,
    { container },
  );
}

async function bytesOf(url: string) {
  return Array.from(new Uint8Array(await (await fetch(url)).arrayBuffer()));
}

it("plays the video and audio the user sent, read from the session's input", async () => {
  reads.length = 0;
  await using screen = await renderSession();
  const video = await vi.waitFor(() => {
    const element = screen.container.querySelector("video");
    expect(element?.getAttribute("src")).toMatch(/^blob:/);
    return element!;
  });
  screen.getByRole("button", { name: "Preview note.wav" }).element().scrollIntoView();
  const audio = await vi.waitFor(() => {
    const element = screen.container.querySelector("audio");
    expect(element?.getAttribute("src")).toMatch(/^blob:/);
    return element!;
  });

  expect(await bytesOf(video.src)).toEqual(Array.from(BYTES["clip.mp4"]));
  expect(await bytesOf(audio.src)).toEqual(Array.from(BYTES["note.wav"]));
  expect(reads.toSorted((left, right) => left.name.localeCompare(right.name))).toEqual([
    { sessionId: "ses_media", messageId: "msg_in", name: "clip.mp4" },
    { sessionId: "ses_media", messageId: "msg_in", name: "note.wav" },
  ]);
});

it("reads an attachment shown under a child thread from the session that holds it", async () => {
  reads.length = 0;
  const [input] = items;
  const child = { ...input, id: "msg_child", attachments: [attachment("clip.mp4", "video/mp4")] };
  await using screen = await renderSession({
    timelineEntries: sessionEntries([child as Item]),
    threadId: "ses_media~thr_child",
  });
  await vi.waitFor(() =>
    expect(screen.container.querySelector("video")?.getAttribute("src")).toMatch(/^blob:/),
  );
  expect(reads).toEqual([{ sessionId: "ses_media", messageId: "msg_child", name: "clip.mp4" }]);
});

it("previews an SVG file the user sent from the session's input", async () => {
  reads.length = 0;
  const svg = {
    type: "file" as const,
    id: "msg_svg-0",
    name: "logo.svg",
    mimeType: "image/svg+xml",
    sizeBytes: BYTES["logo.svg"].length,
  };
  const record = {
    version: 1 as const,
    kind: "file" as const,
    contextId: ComposerContextId.make("file_logo"),
    label: svg.name,
    attachmentId: svg.id,
    name: svg.name,
    mimeType: svg.mimeType,
    sizeBytes: svg.sizeBytes,
  };
  await using screen = await renderSession({
    timelineEntries: [
      {
        id: "entry-svg",
        kind: "message",
        createdAt: stamp.occurredAt,
        message: {
          id: MessageId.make("msg_svg"),
          role: "user",
          text: `Use ${formatComposerContextReference(record)} as the logo`,
          runId: null,
          createdAt: stamp.occurredAt,
          updatedAt: stamp.occurredAt,
          streaming: false,
          attachments: [svg],
          context: { version: 1, records: [record] },
        },
      },
    ] as TimelineProps["timelineEntries"],
  });
  await vi.waitFor(() =>
    expect(screen.container.querySelector('img[src^="blob:"]')).not.toBeNull(),
  );
  expect(reads).toEqual([{ sessionId: "ses_media", messageId: "msg_svg", name: "logo.svg" }]);
});

it("shows the image a tool returned from the bytes in its Paddock result", async () => {
  const onImageExpand = vi.fn<TimelineProps["onImageExpand"]>();
  await using screen = await renderSession({ onImageExpand });
  await screen.getByRole("button", { name: /^Worked for/ }).click();
  await screen.getByRole("button", { name: "Browser take screenshot" }).click();
  const image = screen.getByAltText("Tool output image");
  await expect.element(image).toHaveAttribute("src", `data:image/png;base64,${PNG}`);
  await expect.poll(() => (image.element() as HTMLImageElement).naturalWidth).toBe(1);
  await image.click();
  expect(onImageExpand.mock.calls[0]?.[0].images[0]?.actionsSource?.name).toBe("tool-output-1.png");
});
