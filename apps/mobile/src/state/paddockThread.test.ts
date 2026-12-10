import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  files: new Map<string, Uint8Array>(),
  readAttachment: vi.fn<(messageId: string, name: string) => Promise<{ data: Uint8Array }>>(),
  session: vi.fn<(id: string) => unknown>(),
}));

vi.mock("expo-file-system", () => {
  const join = (parts: ReadonlyArray<unknown>) =>
    parts.map((part) => (typeof part === "string" ? part : String(part))).join("/");
  class Directory {
    readonly uri: string;
    constructor(...parts: unknown[]) {
      this.uri = join(parts);
    }
    toString() {
      return this.uri;
    }
    create() {}
  }
  class File {
    readonly uri: string;
    constructor(...parts: unknown[]) {
      this.uri = `file://${join(parts)}`;
    }
    get exists() {
      return mocks.files.has(this.uri);
    }
    write(data: Uint8Array) {
      mocks.files.set(this.uri, data);
    }
    move(destination: File) {
      mocks.files.set(destination.uri, mocks.files.get(this.uri)!);
      mocks.files.delete(this.uri);
    }
  }
  return { Directory, File, Paths: { cache: "cache" } };
});
vi.mock("./paddockClient", () => ({
  readPaddockClient: () => ({ session: mocks.session }),
}));

const { readPaddockImageAttachment } = await import("./paddockThread");
const { paddockAttachmentUriAtom } = await import("./paddockAttachmentUris");
const { appAtomRegistry } = await import("./atom-registry");

const ref = { id: "msg-1-0", messageId: "msg-1", name: "shot.png", mediaType: "image/png" };

describe("readPaddockImageAttachment", () => {
  beforeEach(() => {
    mocks.files.clear();
    mocks.readAttachment.mockReset();
    mocks.session.mockReset();
    mocks.session.mockReturnValue({ readAttachment: mocks.readAttachment });
  });

  it("reads an image once from the session into the cache the feed shows", async () => {
    mocks.readAttachment.mockResolvedValue({ data: new Uint8Array([1, 2, 3]) });
    await readPaddockImageAttachment("ses-1", ref);
    expect(mocks.session).toHaveBeenCalledWith("ses-1");
    expect(mocks.readAttachment).toHaveBeenCalledWith("msg-1", "shot.png");
    const uri = appAtomRegistry.get(paddockAttachmentUriAtom(ref.id));
    expect(uri).toBe("file://cache/paddock-attachments/ses-1/msg-1-0.png");
    expect(mocks.files.get(uri!)).toEqual(new Uint8Array([1, 2, 3]));
    expect([...mocks.files.keys()].some((key) => key.endsWith(".part"))).toBe(false);
    await readPaddockImageAttachment("ses-1", ref);
    expect(mocks.readAttachment).toHaveBeenCalledTimes(1);
  });

  it("names the cache file by attachment id, never by the sender's file name", async () => {
    const hostile = { ...ref, id: "msg-4-0", messageId: "msg-4", name: "../../evil" };
    mocks.readAttachment.mockResolvedValueOnce({ data: new Uint8Array([7]) });
    await readPaddockImageAttachment("ses-1", hostile);
    expect(appAtomRegistry.get(paddockAttachmentUriAtom(hostile.id))).toBe(
      "file://cache/paddock-attachments/ses-1/msg-4-0",
    );
  });

  it("reuses a cached copy and leaves a failed read for the next visit", async () => {
    const cached = { ...ref, id: "msg-2-0", messageId: "msg-2" };
    mocks.files.set("file://cache/paddock-attachments/ses-1/msg-2-0.png", new Uint8Array());
    await readPaddockImageAttachment("ses-1", cached);
    expect(mocks.readAttachment).not.toHaveBeenCalled();
    expect(appAtomRegistry.get(paddockAttachmentUriAtom(cached.id))).toBe(
      "file://cache/paddock-attachments/ses-1/msg-2-0.png",
    );

    const failing = { ...ref, id: "msg-3-0", messageId: "msg-3" };
    mocks.readAttachment.mockRejectedValueOnce(new Error("offline"));
    await readPaddockImageAttachment("ses-1", failing);
    expect(appAtomRegistry.get(paddockAttachmentUriAtom(failing.id))).toBeNull();
    mocks.readAttachment.mockResolvedValueOnce({ data: new Uint8Array([9]) });
    await readPaddockImageAttachment("ses-1", failing);
    expect(appAtomRegistry.get(paddockAttachmentUriAtom(failing.id))).not.toBeNull();
  });
});
