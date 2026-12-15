import type { ChatAttachment } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const rendered = vi.hoisted(() => ({
  images: [] as Array<{ uri: string; headers: Record<string, string> }>,
  symbols: [] as string[],
}));

vi.mock("react-native", () => ({
  View: (props: { children?: ReactNode }) => props.children,
  ScrollView: (props: { children?: ReactNode }) => props.children,
  Pressable: (props: { children?: ReactNode }) => props.children ?? null,
}));
vi.mock("expo-image", () => ({
  Image: (props: { source: { uri: string; headers: Record<string, string> } }) => {
    rendered.images.push(props.source);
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
vi.mock("../../padcodeEvents", () => ({ subscribePadcodeEvents: () => () => {} }));
vi.mock("../../state/queued-run-edit", () => ({ beginQueuedRunEdit: () => {} }));
vi.mock("../../padcodeApi", () => ({
  fetchQueues: async () => [],
  appendQueuedMessage: async () => null,
  replaceQueuedMessage: async () => null,
  deleteQueuedMessage: async () => null,
  sendQueuedMessageNow: async () => null,
  resumeQueue: async () => null,
  fetchQueuedAttachment: async () => new Uint8Array(),
  padcodeBearerToken: () => "padcode-token",
  authorizationHeaders: (token: string | null) =>
    token === null ? {} : { authorization: `Bearer ${token}` },
  queuedAttachmentUrl: (sessionId: string, messageId: string, index: number) =>
    `https://api.test/sessions/${sessionId}/queue/${messageId}/attachments/${index}`,
}));

import { ComposerQueuedEditAttachments } from "./ComposerQueuedEdit";

const attachment = (id: string, name: string, mimeType: string): ChatAttachment => ({
  type: mimeType.startsWith("image/") ? "image" : "file",
  id,
  name,
  mimeType,
  sizeBytes: 3,
});

it("shows a queued message's images from the Padcode API queue while it is edited", () => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  act(() =>
    root.render(
      <ComposerQueuedEditAttachments
        sessionId="ses_1"
        messageId="msg_1"
        attachments={[
          attachment("queued-0", "shot.png", "image/png"),
          attachment("queued-1", "notes.pdf", "application/pdf"),
        ]}
        disabled={false}
        onRemove={() => {}}
      />,
    ),
  );
  expect(rendered.images).toEqual([
    {
      uri: "https://api.test/sessions/ses_1/queue/msg_1/attachments/0",
      headers: { authorization: "Bearer padcode-token" },
    },
  ]);
  expect(rendered.symbols).toContain("doc");
  act(() => root.unmount());
});
