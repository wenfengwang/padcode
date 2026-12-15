import { ComposerContextId, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { act, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  buttons: new Map<string, () => void>(),
  resources: [] as unknown[],
  shares: [] as Array<{ url: string; signal: AbortSignal }>,
  share: null as null | ((input: { url: string; signal: AbortSignal }) => Promise<void>),
}));

vi.mock("react-native", () => ({
  View: (props: { children?: ReactNode }) => props.children ?? null,
  Pressable: (props: { children?: ReactNode }) => props.children ?? null,
}));
vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "uuid", randomHex: () => "0000" }));
vi.mock("expo-image", () => ({ Image: () => null }));
vi.mock("./ui/Button", () => ({
  Button: (props: { label: string; onPress: () => void }) => {
    harness.buttons.set(props.label, props.onPress);
    return null;
  },
}));
vi.mock("./ui/Dialog", () => ({ alert: vi.fn() }));
vi.mock("./ui/AppText", () => ({ AppText: () => null }));
vi.mock("./ui/FilePreviewModal", () => ({ FilePreviewModal: () => null }));
vi.mock("./ui/NativePresentation", () => ({
  PresentationSource: (props: { children?: ReactNode }) => props.children,
}));
vi.mock("../lib/localAttachmentPreview", () => ({
  loadLocalAttachmentPreview: vi.fn(),
  useLocalAttachmentPreview: () => ({ uri: null, error: null }),
}));
vi.mock("../lib/assetImageSource", () => ({ assetImageSource: () => ({}) }));
vi.mock("../lib/environmentRequestHeaders", () => ({
  environmentRequestHeaders: () => ({}),
  useEnvironmentRequestHeaders: () => ({}),
}));
vi.mock("../lib/attachmentDownload", () => ({
  shareAttachmentUrl: (input: { url: string; signal: AbortSignal }) => {
    harness.shares.push(input);
    return harness.share?.(input) ?? Promise.resolve();
  },
}));
vi.mock("../state/assets", () => ({
  useAssetUrlState: (_environmentId: unknown, resource: unknown) => {
    harness.resources.push(resource);
    return { state: { _tag: "Loading" }, retry: () => {} };
  },
  useAssetUrlOpener: () => async () => "file:///cache/paddock/report.pdf",
}));

import { ComposerContextAttachment } from "./ComposerContextAttachment";

const record = {
  version: 1 as const,
  kind: "file" as const,
  contextId: ComposerContextId.make("ctx-report"),
  label: "report.pdf",
  attachmentId: "att_report",
  name: "report.pdf",
  mimeType: "application/pdf",
  sizeBytes: 3,
};

beforeEach(() => {
  harness.buttons = new Map();
  harness.resources = [];
  harness.shares = [];
  harness.share = null;
});

function renderAttachment() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  act(() =>
    root.render(
      <ComposerContextAttachment
        record={record}
        environmentId={EnvironmentId.make("agt_1")}
        threadId={ThreadId.make("ses_1")}
      />,
    ),
  );
  return { unmount: () => act(() => root.unmount()) };
}

it("shares a sent message's file from the local copy its thread's attachment was read into", async () => {
  const view = renderAttachment();
  expect(harness.resources.at(-1)).toMatchObject({
    _tag: "attachment",
    attachmentId: "att_report",
    threadId: "ses_1",
  });
  await act(async () => harness.buttons.get("Open or share attachment")?.());
  expect(harness.shares.map((share) => share.url)).toEqual(["file:///cache/paddock/report.pdf"]);
  view.unmount();
});

it("stops a share still preparing when the sheet closes", async () => {
  harness.share = () => new Promise(() => {});
  const view = renderAttachment();
  await act(async () => harness.buttons.get("Open or share attachment")?.());
  const signal = harness.shares.at(-1)?.signal;
  expect(signal?.aborted).toBe(false);
  view.unmount();
  expect(signal?.aborted).toBe(true);
});
