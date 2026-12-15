import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
  COMPOSER_CONTEXT_MAX_RECORDS,
  ComposerContextId,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { PaddockResourceError } from "@t3tools/client-runtime/state/paddock-resource-urls";
import { encodeComposerContextFragment } from "@t3tools/shared/composerContextClipboard";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
} from "@t3tools/shared/composerContextReferences";
import { addThreadLinkAppUrl } from "@t3tools/shared/threadLinks";

addThreadLinkAppUrl("https://code.paddockai.dev");

const mocks = vi.hoisted(() => ({
  open: vi.fn(),
  persist: vi.fn(),
  remove: vi.fn(),
  local: vi.fn(),
  preview: vi.fn(),
  release: vi.fn(),
  sequence: 0,
}));
vi.mock("expo", () => ({ requireNativeModule: vi.fn() }));
vi.mock("expo-file-system", () => ({
  File: class {
    size = 42;
  },
}));
vi.mock("../state/atom-registry", () => ({
  appAtomRegistry: { get: (atom: unknown) => (atom === "environments" ? [] : undefined) },
}));
vi.mock("../state/workspace", () => ({
  workspaceConnections: { environmentsAtom: "environments" },
}));
vi.mock("../state/paddockResourceUrls", () => ({ paddockResourceUrls: { open: mocks.open } }));
vi.mock("../state/threads", () => ({
  environmentThreadShells: { threadShellAtom: (value: unknown) => value },
}));
vi.mock("../state/use-composer-drafts", () => ({
  waitForComposerDraftsLoaded: async () => {},
  findLocalComposerClipboardAttachment: mocks.local,
}));
vi.mock("./localAttachmentPreview", () => ({ loadLocalAttachmentPreview: mocks.preview }));
vi.mock("./composerImages", () => ({
  persistComposerAttachmentFile: mocks.persist,
  removePersistedComposerAttachmentFile: mocks.remove,
}));
vi.mock("./uuid", () => ({ uuidv4: () => `import-${++mocks.sequence}` }));

import { importComposerContextClipboard } from "./composerContextClipboard";
import { createComposerContextHistory } from "./composerContext";

const image = {
  version: 1 as const,
  kind: "image" as const,
  contextId: ComposerContextId.make("image-source"),
  label: "Checkout",
  name: "checkout.png",
  mimeType: "image/png",
  sizeBytes: 7,
  attachmentId: "source-file",
  source: {
    kind: "snap-shot" as const,
    capturedAt: "2026-01-01T00:00:00.000Z",
    appName: "Finder",
    windowTitle: "Downloads",
    accessibleText: "Downloads",
  },
};
const terminal = {
  version: 1 as const,
  kind: "terminal" as const,
  contextId: ComposerContextId.make("terminal-source"),
  label: "Build",
  terminalId: "main",
  terminalLabel: "Terminal",
  lineStart: 1,
  lineEnd: 1,
  text: "Build failed",
};
const clipboard = {
  text: "![Checkout](t3-context://v1/image/image-source) [Build](t3-context://v1/terminal/terminal-source)",
  fragment: encodeComposerContextFragment({
    version: 1,
    source: { environmentId: EnvironmentId.make("source"), threadId: ThreadId.make("ses_source") },
    records: [image, terminal],
  })!,
  html: "",
};

const localThread = {
  version: 1 as const,
  kind: "thread" as const,
  contextId: ComposerContextId.make("thread_local-thread"),
  label: "Local discussion",
  environmentId: EnvironmentId.make("destination"),
  threadId: ThreadId.make("local-thread"),
  title: "Local discussion",
};
const foreignThread = {
  ...localThread,
  contextId: ComposerContextId.make("thread_foreign-thread"),
  label: "Remote discussion",
  environmentId: EnvironmentId.make("source"),
  threadId: ThreadId.make("foreign-thread"),
  title: "Remote discussion",
};
const mixedRecords = [foreignThread, localThread, terminal, image];
const mixedClipboard = {
  text: `Compare these findings: ${mixedRecords.map(formatComposerContextReference).join(" ")} before changing anything.`,
  fragment: encodeComposerContextFragment({
    version: 1,
    source: { environmentId: EnvironmentId.make("source"), threadId: ThreadId.make("ses_source") },
    records: [
      ...mixedRecords,
      {
        ...foreignThread,
        contextId: ComposerContextId.make("thread_uncopied-thread"),
        threadId: ThreadId.make("uncopied-thread"),
        title: "Not in the copied selection",
      },
    ],
  })!,
  html: "",
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.sequence = 0;
  mocks.local.mockReturnValue(undefined);
  mocks.open.mockResolvedValue({ url: "file:///download.png", release: mocks.release });
  mocks.persist.mockResolvedValue("file:///owned.png");
  mocks.remove.mockResolvedValue(undefined);
});

describe("mobile context clipboard imports", () => {
  it("copies original bytes and rewrites file bindings using a signal without throwIfAborted", async () => {
    const signal = { aborted: false } as AbortSignal;
    const result = await importComposerContextClipboard(clipboard, 0, signal);
    expect(result?.failures).toEqual([]);
    expect(result?.attachments[0]).toMatchObject({
      fileUri: "file:///owned.png",
      sizeBytes: 42,
      source: image.source,
    });
    expect(result?.context.records[0]).toMatchObject({
      contextId: "import-1",
      attachmentId: result?.attachments[0]?.id,
    });
    expect(result?.context.records[1]).toMatchObject({ text: "Build failed" });
    expect(result?.text).toContain("/image/import-1)");
    expect(mocks.open).toHaveBeenCalledWith(
      EnvironmentId.make("source"),
      {
        _tag: "attachment",
        attachmentId: "source-file",
        threadId: "ses_source",
        fileName: "checkout.png",
        mimeType: "image/png",
      },
      { signal },
    );
    expect(mocks.persist).toHaveBeenCalledWith(
      "file:///download.png",
      "checkout.png",
      expect.any(Number),
    );
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it("says an attachment copied without its source thread is no longer available", async () => {
    const result = await importComposerContextClipboard(
      {
        ...clipboard,
        fragment: encodeComposerContextFragment({
          version: 1,
          source: { environmentId: EnvironmentId.make("source") },
          records: [image, terminal],
        })!,
      },
      0,
      new AbortController().signal,
    );
    expect(mocks.open).not.toHaveBeenCalled();
    expect(result?.failures).toEqual([
      {
        name: "checkout.png",
        reason: "This attachment is no longer available. Attach the file again.",
      },
    ]);
    expect(result?.context.records).toEqual([{ ...terminal, contextId: "import-2" }]);
  });

  it("lets go of the source file when its copy fails", async () => {
    mocks.persist.mockRejectedValueOnce(new Error("disk full"));
    const result = await importComposerContextClipboard(clipboard, 0, new AbortController().signal);
    expect(result?.failures).toEqual([{ name: "checkout.png", reason: "disk full" }]);
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it("reuses an attachment the destination already sends instead of copying it", async () => {
    mocks.open.mockRejectedValue(new Error("source disconnected"));
    const result = await importComposerContextClipboard(
      clipboard,
      0,
      new AbortController().signal,
      0,
      EnvironmentId.make("source"),
      new Set([image.attachmentId]),
    );
    expect(mocks.open).not.toHaveBeenCalled();
    expect(result?.failures).toEqual([]);
    expect(result?.attachments).toEqual([]);
    expect(result?.context.records[0]).toMatchObject({ attachmentId: image.attachmentId });
  });

  it("keeps failed attachment references visibly unavailable without dropping text context", async () => {
    mocks.open.mockRejectedValue(
      new PaddockResourceError({ message: "This file is too large to open here." }),
    );
    const result = await importComposerContextClipboard(clipboard, 0, new AbortController().signal);
    expect(result?.attachments).toEqual([]);
    expect(result?.failures).toEqual([
      { name: "checkout.png", reason: "This file is too large to open here." },
    ]);
    expect(result?.text).toContain("/image/import-1)");
    expect(result?.context.records).toEqual([{ ...terminal, contextId: "import-2" }]);
  });

  it("releases a newly owned file if the destination closes during its copy", async () => {
    const controller = new AbortController();
    mocks.persist.mockImplementationOnce(async () => {
      controller.abort();
      return "file:///owned.png";
    });
    await expect(importComposerContextClipboard(clipboard, 0, controller.signal)).rejects.toThrow(
      "cancelled",
    );
    expect(mocks.remove).toHaveBeenCalledWith("file:///owned.png");
    expect(mocks.release).toHaveBeenCalledOnce();
  });

  it("releases its files if cancelled after the last copy finishes", async () => {
    const controller = new AbortController();
    mocks.release.mockImplementationOnce(() => controller.abort());
    const imageOnly = {
      text: "![Checkout](t3-context://v1/image/image-source)",
      fragment: encodeComposerContextFragment({
        version: 1,
        source: {
          environmentId: EnvironmentId.make("source"),
          threadId: ThreadId.make("ses_source"),
        },
        records: [image],
      })!,
      html: "",
    };
    await expect(importComposerContextClipboard(imageOnly, 0, controller.signal)).rejects.toThrow(
      "cancelled",
    );
    expect(mocks.remove).toHaveBeenCalledWith("file:///owned.png");
  });

  it("can copy an image before its source upload completes", async () => {
    mocks.local.mockReturnValue({
      id: "source-file",
      type: "image",
      dataUrl: "data:image/png;base64,YWJj",
      previewUri: "data:image/png;base64,YWJj",
      name: "checkout.png",
      mimeType: "image/png",
      sizeBytes: 3,
    });
    const result = await importComposerContextClipboard(clipboard, 0, new AbortController().signal);
    expect(result?.attachments[0]).toMatchObject({
      dataUrl: "data:image/png;base64,YWJj",
      uploadedAttachmentId: undefined,
    });
    expect(mocks.open).not.toHaveBeenCalled();
  });

  it("pastes local threads, text context and files at the cap after excluding foreign threads", async () => {
    const result = await importComposerContextClipboard(
      mixedClipboard,
      0,
      new AbortController().signal,
      COMPOSER_CONTEXT_MAX_RECORDS - 3,
      EnvironmentId.make("destination"),
    );
    expect(result).not.toBeNull();
    expect(result!.context.records).toEqual([
      { ...localThread, contextId: expect.any(String) },
      { ...terminal, contextId: expect.any(String) },
      { ...image, contextId: expect.any(String), attachmentId: result!.attachments[0]!.id },
    ]);
    expect(result!.attachments).toEqual([
      expect.objectContaining({ name: image.name, fileUri: "file:///owned.png" }),
    ]);
    expect(result!.failures).toEqual([]);
    expect(result!.skippedThreads).toEqual([foreignThread.title]);
    const references = collectComposerContextReferences(result!.text);
    expect(references.map((reference) => reference.label)).toEqual(
      mixedRecords.map((record) => record.label),
    );
    expect(result!.context.records.map((record) => record.contextId)).toEqual(
      references.slice(1).map((reference) => reference.contextId),
    );
    expect(
      references.every(
        (reference) => !mixedRecords.some((record) => record.contextId === reference.contextId),
      ),
    ).toBe(true);
    expect(
      result!.context.records.some((record) => record.contextId === references[0]!.contextId),
    ).toBe(false);
    expect(result!.text).toMatch(/^Compare these findings: .* before changing anything\.$/);

    const restoreHistory = createComposerContextHistory();
    restoreHistory(formatComposerContextReference(foreignThread), {
      version: 1,
      records: [foreignThread],
    });
    expect(restoreHistory(`${result!.text} Next step`, result!.context)).toEqual(result!.context);

    mocks.open.mockClear();
    await expect(
      importComposerContextClipboard(
        mixedClipboard,
        0,
        new AbortController().signal,
        COMPOSER_CONTEXT_MAX_RECORDS - 2,
        EnvironmentId.make("destination"),
      ),
    ).rejects.toThrow("Remove some context");
    expect(mocks.open).not.toHaveBeenCalled();
  });

  // regression: #18322 don't send or paste attached threads a machine can't read
  it("reports foreign threads and failed files together while keeping the rest of a paste", async () => {
    mocks.open.mockRejectedValueOnce(new Error("source disconnected"));
    const result = await importComposerContextClipboard(
      mixedClipboard,
      0,
      new AbortController().signal,
      0,
      EnvironmentId.make("destination"),
    );
    expect(result).not.toBeNull();
    expect(result!.context.records).toEqual([
      { ...localThread, contextId: expect.any(String) },
      { ...terminal, contextId: expect.any(String) },
    ]);
    expect(result!.attachments).toEqual([]);
    expect(result!.failures).toEqual([{ name: image.name, reason: "source disconnected" }]);
    expect(result!.skippedThreads).toEqual([foreignThread.title]);
    const references = collectComposerContextReferences(result!.text);
    expect(references.map((reference) => reference.label)).toEqual(
      mixedRecords.map((record) => record.label),
    );
    expect(
      references
        .filter(
          (reference) =>
            !result!.context.records.some((record) => record.contextId === reference.contextId),
        )
        .map((reference) => reference.label),
    ).toEqual([foreignThread.label, image.label]);
    expect(result!.text).toMatch(/^Compare these findings: .* before changing anything\.$/);
  });

  it("preserves both machines' thread references when pasting without a destination", async () => {
    const result = await importComposerContextClipboard(
      mixedClipboard,
      0,
      new AbortController().signal,
    );
    expect(result).not.toBeNull();
    expect(result!.context.records).toEqual([
      { ...foreignThread, contextId: expect.any(String) },
      { ...localThread, contextId: expect.any(String) },
      { ...terminal, contextId: expect.any(String) },
      { ...image, contextId: expect.any(String), attachmentId: result!.attachments[0]!.id },
    ]);
    expect(result!.attachments).toHaveLength(1);
    expect(result!.failures).toEqual([]);
    expect(
      collectComposerContextReferences(result!.text).map((reference) => reference.contextId),
    ).toEqual(result!.context.records.map((record) => record.contextId));
  });

  it("pastes a thread link as a chip only where the destination's agent reads its machine", async () => {
    const text = [
      "https://code.paddockai.dev/threads/destination/local-thread",
      "<t3-thread://v2/source/foreign-thread>",
    ].join(" ");
    const result = await importComposerContextClipboard(
      { text, fragment: "", html: "" },
      0,
      new AbortController().signal,
      0,
      EnvironmentId.make("destination"),
    );
    const [record] = result!.context.records;
    expect(record).toMatchObject({
      kind: "thread",
      environmentId: "destination",
      threadId: "local-thread",
    });
    expect(result!.text).toBe(
      `[Thread](t3-context://v1/thread/${record!.contextId}) <t3-thread://v2/source/foreign-thread>`,
    );
    expect(
      await importComposerContextClipboard(
        { text: "plain text", fragment: "", html: "" },
        0,
        new AbortController().signal,
      ),
    ).toBeNull();
  });
});
