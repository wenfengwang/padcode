import { type ChatAttachment, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import type { FilePreviewSource } from "../../components/ui/FilePreviewModal";

const rendered = vi.hoisted(() => ({
  images: [] as Array<{ uri: string; cacheKey: string; headers: Record<string, string> }>,
  symbols: [] as string[],
  failures: [] as Array<() => void>,
  presses: new Map<string, () => void>(),
}));
const assets = vi.hoisted(() => ({
  resources: [] as Array<{ readonly attachmentId: string }>,
  states: new Map<string, { readonly _tag: string; readonly url?: string }>(),
  retried: [] as string[],
}));

vi.mock("react-native", () => ({
  View: (props: { children?: ReactNode }) => props.children ?? null,
  Pressable: (props: {
    children?: ReactNode;
    accessibilityLabel?: string;
    onPress: () => void;
  }) => {
    rendered.presses.set(props.accessibilityLabel ?? "", props.onPress);
    return <button aria-label={props.accessibilityLabel}>{props.children}</button>;
  },
}));
vi.mock("expo-image", () => ({
  Image: (props: {
    source: { uri: string; cacheKey: string; headers: Record<string, string> };
    onError: () => void;
  }) => {
    rendered.images.push(props.source);
    rendered.failures.push(props.onError);
    return null;
  },
}));
vi.mock("../../components/ui/AppText", () => ({
  AppText: (props: { children?: ReactNode }) => <span>{props.children}</span>,
}));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: (props: { name: string }) => {
    rendered.symbols.push(props.name);
    return null;
  },
}));
vi.mock("../../state/assets", () => ({
  useAssetUrlState: (_environmentId: string, resource: { readonly attachmentId: string }) => {
    assets.resources.push(resource);
    return {
      state: assets.states.get(resource.attachmentId) ?? { _tag: "Loading" },
      retry: () => assets.retried.push(resource.attachmentId),
    };
  },
}));
vi.mock("../../lib/environmentRequestHeaders", () => ({
  useEnvironmentRequestHeaders: (_environmentId: string, url: string | null) =>
    url === null ? {} : { authorization: "Bearer agent-token" },
}));
vi.mock("../../lib/attachmentDownload", () => ({ downloadAttachmentForPreview: vi.fn() }));
vi.mock("../../state/agents", () => ({
  subscribeServerEvents: () => () => {},
  agentScopeFor: () => ({ userId: "one", signal: new AbortController().signal }),
}));
vi.mock("../../state/queued-run-edit", () => ({ beginQueuedRunEdit: () => {} }));
vi.mock("../../padcodeApi", () => ({
  fetchQueues: async () => [],
  appendQueuedMessage: async () => null,
  replaceQueuedMessage: async () => null,
  deleteQueuedMessage: async () => null,
  sendQueuedMessageNow: async () => null,
  resumeQueue: async () => null,
  fetchQueuedAttachment: async () => ({ data: new Uint8Array(), mediaType: "" }),
  padcodeBearerToken: () => "padcode-token",
  authorizationHeaders: (token: string | null) =>
    token === null ? {} : { authorization: `Bearer ${token}` },
  queuedAttachmentUrl: (sessionId: string, messageId: string, index: number) =>
    `https://api.test/sessions/${sessionId}/queue/${messageId}/attachments/${index}`,
}));

import {
  PaddockQueueAttachmentThumbnails,
  QueueAttachmentThumbnails,
} from "./queuedAttachmentImages";

const attachment = (type: "image" | "file", name: string, mimeType: string): ChatAttachment => ({
  type,
  id: `msg_1:${name}`,
  name,
  mimeType,
  sizeBytes: 3,
});
const image = (name: string) => attachment("image", name, "image/png");
const url = (index: number) => `https://api.test/sessions/ses_1/queue/msg_1/attachments/${index}`;

beforeEach(() => {
  rendered.images = [];
  rendered.symbols = [];
  rendered.failures = [];
  rendered.presses = new Map();
  assets.resources = [];
  assets.states = new Map();
  assets.retried = [];
});

function renderThumbnails(
  updatedAt: string,
  attachments: ReadonlyArray<ChatAttachment>,
  onPressPreview: (source: FilePreviewSource) => void = () => {},
) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = (at: string) =>
    act(() =>
      root.render(
        <QueueAttachmentThumbnails
          sessionId="ses_1"
          messageId="msg_1"
          updatedAt={at}
          attachments={attachments}
          onPressPreview={onPressPreview}
        />,
      ),
    );
  render(updatedAt);
  return { container, render, unmount: () => act(() => root.unmount()) };
}

it("lists a queued message's first images, cached per revision, and counts the rest", () => {
  const list = renderThumbnails("2026-12-15T10:00:00.000Z", [
    image("a.png"),
    attachment("file", "notes.pdf", "application/pdf"),
    image("b.png"),
    image("c.png"),
    image("d.png"),
  ]);
  expect(rendered.images.map((source) => source.cacheKey)).toEqual([
    `one:${url(0)}@2026-12-15T10:00:00.000Z`,
    `one:${url(2)}@2026-12-15T10:00:00.000Z`,
    `one:${url(3)}@2026-12-15T10:00:00.000Z`,
  ]);
  expect(rendered.images[0]?.headers).toEqual({ authorization: "Bearer padcode-token" });
  expect(list.container.textContent).toBe("+2");

  rendered.images = [];
  list.render("2026-12-15T11:00:00.000Z");
  expect(rendered.images[0]?.cacheKey).toBe(`one:${url(0)}@2026-12-15T11:00:00.000Z`);
  list.unmount();
});

it("shows the photo placeholder for a thumbnail that fails, and previews the gallery on press", () => {
  const previews: FilePreviewSource[] = [];
  const list = renderThumbnails(
    "2026-12-15T10:00:00.000Z",
    [image("a.png"), image("b.png")],
    (source) => previews.push(source),
  );
  act(() => rendered.failures[0]?.());
  expect(rendered.symbols).toEqual(["photo"]);
  // The failed thumbnail is one button that retries; no second button sits inside it.
  expect(list.container.querySelector("button button")).toBeNull();
  expect([...list.container.querySelectorAll("button")].map((button) => button.ariaLabel)).toEqual([
    "Retry",
    "Open b.png",
  ]);
  rendered.images = [];
  act(() => rendered.presses.get("Retry")?.());
  expect(rendered.images.map((source) => source.uri)).toEqual([url(0)]);
  expect(previews).toEqual([]);

  act(() => rendered.presses.get("Open b.png")?.());
  expect(previews.at(-1)).toMatchObject({
    kind: "image",
    uri: url(1),
    name: "b.png",
    gallery: [
      { kind: "image", uri: url(0), name: "a.png" },
      { kind: "image", uri: url(1), name: "b.png" },
    ],
  });
  list.unmount();
});

it("leaves out an attachment the chat shows as a file, whatever its type", () => {
  const list = renderThumbnails("2026-12-15T10:00:00.000Z", [
    attachment("file", "scan.png", "image/png"),
    image("a.png"),
  ]);
  expect(rendered.images.map((source) => source.uri)).toEqual([url(1)]);
  expect(list.container.textContent).toBe("+1");
  list.unmount();
});

function renderPaddockThumbnails(
  attachments: ReadonlyArray<ChatAttachment>,
  onPressPreview: (source: FilePreviewSource) => void = () => {},
) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.createElement("div");
  const root = createRoot(container);
  const render = () =>
    act(() =>
      root.render(
        <PaddockQueueAttachmentThumbnails
          environmentId={EnvironmentId.make("agt_1")}
          threadId={ThreadId.make("ses_1")}
          attachments={attachments}
          onPressPreview={onPressPreview}
        />,
      ),
    );
  render();
  return { container, render, unmount: () => act(() => root.unmount()) };
}

const paddockImage = (index: number, name: string): ChatAttachment => ({
  type: "image",
  id: `in_1-${index}`,
  name,
  mimeType: "image/png",
  sizeBytes: 3,
});

it("reads a Paddock-queued input's images through the attachment resolver, as its sent copy does", () => {
  assets.states.set("in_1-0", { _tag: "Success", url: "https://agent.test/a.png" });
  const previews: FilePreviewSource[] = [];
  const list = renderPaddockThumbnails(
    [
      paddockImage(0, "a.png"),
      { type: "file", id: "in_1-1", name: "notes.pdf", mimeType: "application/pdf", sizeBytes: 3 },
      paddockImage(2, "b.png"),
    ],
    (source) => previews.push(source),
  );
  expect(assets.resources).toEqual([
    {
      _tag: "attachment",
      attachmentId: "in_1-0",
      threadId: "ses_1",
      fileName: "a.png",
      mimeType: "image/png",
    },
    {
      _tag: "attachment",
      attachmentId: "in_1-2",
      threadId: "ses_1",
      fileName: "b.png",
      mimeType: "image/png",
    },
  ]);
  expect(rendered.images).toEqual([
    expect.objectContaining({
      uri: "https://agent.test/a.png",
      headers: { authorization: "Bearer agent-token" },
    }),
  ]);
  expect(list.container.textContent).toBe("+1");
  act(() => rendered.presses.get("Open a.png")?.());
  expect(previews.at(-1)).toMatchObject({
    kind: "image",
    name: "a.png",
    resource: { _tag: "attachment", attachmentId: "in_1-0", threadId: "ses_1" },
    gallery: [
      { kind: "image", name: "a.png", resource: { attachmentId: "in_1-0" } },
      { kind: "image", name: "b.png", resource: { attachmentId: "in_1-2" } },
    ],
  });
  list.unmount();
});

it("shows the photo placeholder for a Paddock-queued image it cannot read, and retries on press", () => {
  assets.states.set("in_1-0", { _tag: "Failure" });
  const list = renderPaddockThumbnails([paddockImage(0, "a.png")]);
  expect(rendered.symbols).toEqual(["photo"]);
  expect(rendered.images).toEqual([]);
  expect([...list.container.querySelectorAll("button")].map((button) => button.ariaLabel)).toEqual([
    "Retry",
  ]);
  act(() => rendered.presses.get("Retry")?.());
  expect(assets.retried).toEqual(["in_1-0"]);
  list.unmount();
});
