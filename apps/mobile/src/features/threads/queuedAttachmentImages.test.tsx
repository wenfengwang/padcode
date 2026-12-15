import type { ChatAttachment } from "@t3tools/contracts";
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
vi.mock("../../padcodeEvents", () => ({ subscribePadcodeEvents: () => () => {} }));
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

import { QueueAttachmentThumbnails } from "./queuedAttachmentImages";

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
    `${url(0)}@2026-12-15T10:00:00.000Z`,
    `${url(2)}@2026-12-15T10:00:00.000Z`,
    `${url(3)}@2026-12-15T10:00:00.000Z`,
  ]);
  expect(rendered.images[0]?.headers).toEqual({ authorization: "Bearer padcode-token" });
  expect(list.container.textContent).toBe("+2");

  rendered.images = [];
  list.render("2026-12-15T11:00:00.000Z");
  expect(rendered.images[0]?.cacheKey).toBe(`${url(0)}@2026-12-15T11:00:00.000Z`);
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
