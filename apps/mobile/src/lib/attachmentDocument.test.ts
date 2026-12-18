import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

const { openAssetUrl } = vi.hoisted(() => ({ openAssetUrl: vi.fn() }));

vi.mock("../state/assets", () => ({
  openAssetUrl,
  useAssetUrlOpener: () => async () => null,
  useFreshAssetUrl: () => ({}),
}));
vi.mock("../components/ui/Dialog", () => ({ alert: () => {} }));
vi.mock("expo-file-system", () => ({ File: vi.fn() }));
vi.mock("./localAttachmentPreview", () => ({
  localAttachmentPreviewAtom: () => null,
  localAttachmentPreviewState: () => ({}),
}));
vi.mock("./attachmentDownload", () => ({
  isLocalAttachmentUri: (uri: string) => /^(file|content):/i.test(uri),
  shareAttachmentUrl: async () => {},
}));
vi.mock("./environmentRequestHeaders", () => ({ environmentRequestHeaders: () => ({}) }));

import { attachmentTextAtom } from "./attachmentDocument";

it("shows why a stale attachment URL could not be opened again", async () => {
  openAssetUrl.mockRejectedValue(new Error("The file could not be loaded. Try again."));
  const atom = attachmentTextAtom({
    uri: "https://padcode.test/attachments/notes.md",
    authorizedAt: 0,
    environmentId: EnvironmentId.make("env"),
    resource: { _tag: "attachment", attachmentId: "att_1", fileName: "notes.md" },
    sizeBytes: 12,
    revision: 0,
  });
  const registry = AtomRegistry.make();
  try {
    registry.mount(atom);
    await vi.waitFor(() => expect(AsyncResult.isFailure(registry.get(atom))).toBe(true));
    expect(Option.getOrNull(AsyncResult.error(registry.get(atom)))?.message).toBe(
      "The file could not be loaded. Try again.",
    );
  } finally {
    registry.dispose();
  }
});
