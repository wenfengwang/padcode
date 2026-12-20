import type { ChatAttachment } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const rendered = vi.hoisted(() => ({
  images: [] as Array<{ uri: string; cacheKey: string; headers: Record<string, string> }>,
  symbols: [] as string[],
  failImage: null as null | (() => void),
  presses: new Map<string, () => void>(),
}));

vi.mock("react-native", () => ({
  View: (props: { children?: ReactNode }) => props.children ?? null,
  ScrollView: (props: { children?: ReactNode }) => props.children,
  Pressable: (props: {
    children?: ReactNode;
    accessibilityLabel?: string;
    onPress: () => void;
  }) => {
    rendered.presses.set(props.accessibilityLabel ?? "", props.onPress);
    return props.children ?? null;
  },
}));
vi.mock("expo-image", () => ({
  Image: (props: {
    source: { uri: string; cacheKey: string; headers: Record<string, string> };
    onError: () => void;
  }) => {
    rendered.images.push(props.source);
    rendered.failImage = props.onError;
    return null;
  },
}));
vi.mock("../../components/ui/AppText", () => ({ AppText: () => null }));
vi.mock("../../components/ui/AppSymbol", () => ({
  SymbolView: (props: { name: string }) => {
    rendered.symbols.push(props.name);
    return null;
  },
}));
vi.mock("../../components/ui/Button", () => ({ Button: () => null }));
vi.mock("../../state/assets", () => ({ useAssetUrlState: () => null }));
vi.mock("../../lib/environmentRequestHeaders", () => ({
  useEnvironmentRequestHeaders: () => ({}),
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

import { ComposerQueuedEditAttachments } from "./ComposerQueuedEdit";

const attachment = (
  id: string,
  name: string,
  mimeType: string,
  type: "image" | "file" = mimeType.startsWith("image/") ? "image" : "file",
): ChatAttachment => ({
  type,
  id,
  name,
  mimeType,
  sizeBytes: 3,
});

const imageUrl = "https://api.test/sessions/ses_1/queue/msg_1/attachments/0";

beforeEach(() => {
  rendered.images = [];
  rendered.symbols = [];
  rendered.failImage = null;
  rendered.presses = new Map();
});

function renderChips(
  attachments: ReadonlyArray<ChatAttachment> = [
    attachment("msg_1:0", "shot.png", "image/png"),
    attachment("msg_1:1", "notes.pdf", "application/pdf"),
  ],
) {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  const render = (updatedAt: string) =>
    act(() =>
      root.render(
        <ComposerQueuedEditAttachments
          sessionId="ses_1"
          messageId="msg_1"
          updatedAt={updatedAt}
          attachments={attachments}
          disabled={false}
          onRemove={() => {}}
        />,
      ),
    );
  return { render, unmount: () => act(() => root.unmount()) };
}

it("shows a queued message's images from the Padcode API queue while it is edited", () => {
  const chips = renderChips();
  chips.render("2026-12-15T10:00:00.000Z");
  expect(rendered.images.at(-1)).toEqual({
    uri: imageUrl,
    cacheKey: `one:${imageUrl}@2026-12-15T10:00:00.000Z`,
    headers: { authorization: "Bearer padcode-token" },
  });
  expect(rendered.symbols).toContain("doc");
  expect(rendered.symbols).not.toContain("photo");
  chips.unmount();
});

it("shows a retrying photo placeholder for an image that fails, and loads a new revision", () => {
  const chips = renderChips();
  chips.render("2026-12-15T10:00:00.000Z");
  act(() => rendered.failImage?.());
  expect(rendered.symbols).toContain("photo");

  rendered.images = [];
  act(() => rendered.presses.get("Retry")?.());
  expect(rendered.images.at(-1)?.cacheKey).toBe(`one:${imageUrl}@2026-12-15T10:00:00.000Z`);

  act(() => rendered.failImage?.());
  rendered.images = [];
  chips.render("2026-12-15T11:00:00.000Z");
  expect(rendered.images.at(-1)?.cacheKey).toBe(`one:${imageUrl}@2026-12-15T11:00:00.000Z`);
  chips.unmount();
});

it("shows a queued attachment the chat keeps as a file as a file, whatever its media type", () => {
  const chips = renderChips([attachment("msg_1:0", "raw.dng", "image/x-adobe-dng", "file")]);
  chips.render("2026-12-15T10:00:00.000Z");
  expect(rendered.images).toEqual([]);
  expect(rendered.symbols).toEqual(["doc", "xmark.circle.fill"]);
  chips.unmount();
});
