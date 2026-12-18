import { PaddockClient } from "@paddockai/client";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

vi.mock("expo/fetch", () => ({ fetch: vi.fn() }));

import { fetch } from "expo/fetch";

import type { DraftComposerAttachment } from "../lib/composerImages";
import { readDraftAttachmentInputs } from "./paddockDraftAttachments";
import { loadReactNativeBlob } from "./reactNativeBlob.test-support";

const image: DraftComposerAttachment = {
  id: "image",
  type: "image",
  name: "IMG_6012.png",
  mimeType: "image/png",
  sizeBytes: 12,
  previewUri: "file:///drafts/IMG_6012.png",
};
const file: DraftComposerAttachment = {
  id: "file",
  type: "file",
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 5,
  fileUri: "file:///drafts/notes.txt",
};

const respond = (response: Pick<Response, "ok"> & Partial<Pick<Response, "status" | "blob">>) =>
  vi.mocked(fetch).mockImplementation(async () => response as never);

beforeEach(() => {
  vi.mocked(fetch).mockReset();
});

describe("readDraftAttachmentInputs", () => {
  it("reads each draft file into a Blob, typed as the draft says", async () => {
    const blob = new Blob(["bytes"]);
    respond({ ok: true, blob: async () => blob });
    await expect(readDraftAttachmentInputs([image, file])).resolves.toEqual([
      { name: "IMG_6012.png", mediaType: "image/png", data: blob },
      { name: "notes.txt", mediaType: "text/plain", data: blob },
    ]);
    expect(vi.mocked(fetch).mock.calls.map(([uri]) => uri)).toEqual([
      "file:///drafts/IMG_6012.png",
      "file:///drafts/notes.txt",
    ]);
  });

  it("says which attachment could not be read", async () => {
    respond({ ok: false, status: 404 });
    await expect(readDraftAttachmentInputs([file])).rejects.toThrow("Could not read 'notes.txt'.");
    vi.mocked(fetch).mockRejectedValue(new TypeError("Network request failed"));
    await expect(readDraftAttachmentInputs([image])).rejects.toThrow(
      "Could not read 'IMG_6012.png'.",
    );
  });
});

describe("a draft's attachments on React Native", () => {
  const rn = loadReactNativeBlob();

  const client = (requests: Array<{ readonly body: unknown }>) =>
    new PaddockClient({
      baseUrl: "https://api.paddock.test",
      fetch: async (_url, init) => {
        requests.push({ body: init?.body });
        return Response.json({ messageId: "msg_1", session: { id: "ses_1" } });
      },
      token: async () => ({
        token: "pdk_at_test",
        id: "tok_1",
        projectId: "prj_1",
        agents: [],
        session: null,
        grants: ["sessions:send"],
        author: { kind: "user", id: "usr_1", name: null },
        expiresAt: "2999-01-01T00:00:00.000Z",
      }),
    });

  it("go out in one multipart body the SDK reads from the native Blobs", async () => {
    const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
    const notes = new TextEncoder().encode("notes");
    vi.mocked(fetch).mockImplementation(async (uri) =>
      String(uri).endsWith(".png")
        ? ({ ok: true, blob: async () => rn.nativeBlob("native-png", png, "") } as never)
        : ({ ok: true, blob: async () => rn.nativeBlob("native-txt", notes, "") } as never),
    );
    using _globals = rn.asGlobals();
    const attachments = await readDraftAttachmentInputs([image, file]);
    const requests: Array<{ readonly body: unknown }> = [];
    await client(requests).session("ses_1").send({ text: "see these", attachments });

    expect(requests).toHaveLength(1);
    const body = requests[0]!.body as Uint8Array;
    expect(body).toBeInstanceOf(Uint8Array);
    const text = Buffer.from(body).toString("latin1");
    expect(
      [...text.matchAll(/name="(\w+)"(?:; filename="([^"]+)")?\r\nContent-Type: ([^\r]+)/g)].map(
        ([, name, fileName, type]) => [name, fileName ?? null, type],
      ),
    ).toEqual([
      ["message", null, "application/json"],
      ["attachment", "IMG_6012.png", "image/png"],
      ["attachment", "notes.txt", "text/plain"],
    ]);
    expect(text).toContain(Buffer.from(png).toString("latin1"));
    expect(text).toContain("notes");
  });

  it("go out as the bytes the app read, too", async () => {
    using _globals = rn.asGlobals();
    const requests: Array<{ readonly body: unknown }> = [];
    await client(requests)
      .session("ses_1")
      .send({
        text: "see image",
        attachments: [{ name: "IMG_6012.png", mediaType: "image/png", data: new Uint8Array(12) }],
      });
    expect(requests).toHaveLength(1);
  });
});
