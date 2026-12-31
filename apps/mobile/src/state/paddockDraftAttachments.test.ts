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

  const client = (requests: Array<ReadonlyArray<unknown>>) =>
    new PaddockClient({
      baseUrl: "https://api.paddock.test",
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        const [, name] = /\/attachments\/([^/]+)$/.exec(path) ?? [];
        if (name === undefined) {
          requests.push([init?.method, path, JSON.parse(String(init?.body)).message]);
          return Response.json({ messageId: "msg_1", session: { id: "ses_1" } });
        }
        const bytes = Array.from(new Uint8Array(init?.body as ArrayBuffer | Uint8Array));
        const mediaType = new Headers(init?.headers).get("content-type");
        requests.push([init?.method, path, mediaType, bytes]);
        return Response.json({ name, mediaType, size: bytes.length, sha256: name });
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

  it("go out one by one as the bytes of the native Blobs, before the message that names them", async () => {
    const png = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 0, 0, 0, 13]);
    const notes = new TextEncoder().encode("notes");
    vi.mocked(fetch).mockImplementation(async (uri) =>
      String(uri).endsWith(".png")
        ? ({ ok: true, blob: async () => rn.nativeBlob("native-png", png, "") } as never)
        : ({ ok: true, blob: async () => rn.nativeBlob("native-txt", notes, "") } as never),
    );
    using _globals = rn.asGlobals();
    const attachments = await readDraftAttachmentInputs([image, file]);
    const requests: Array<ReadonlyArray<unknown>> = [];
    await client(requests)
      .session("ses_1")
      .send({ messageId: "msg_1", text: "see these", attachments });

    const sent = "/v1/sessions/ses_1/messages";
    const [first, second, message] = requests;
    expect([first, second]).toEqual([
      ["PUT", `${sent}/msg_1/attachments/IMG_6012.png`, "image/png", Array.from(png)],
      ["PUT", `${sent}/msg_1/attachments/notes.txt`, "text/plain", Array.from(notes)],
    ]);
    expect(message).toMatchObject([
      "POST",
      sent,
      { text: "see these", attachments: [{ name: "IMG_6012.png" }, { name: "notes.txt" }] },
    ]);
    expect(requests).toHaveLength(3);
  });

  it("go out as the bytes the app read, too", async () => {
    using _globals = rn.asGlobals();
    const requests: Array<ReadonlyArray<unknown>> = [];
    await client(requests)
      .session("ses_1")
      .send({
        text: "see image",
        attachments: [{ name: "IMG_6012.png", mediaType: "image/png", data: new Uint8Array(12) }],
      });
    expect(requests.map(([method]) => method)).toEqual(["PUT", "POST"]);
    expect(requests[0]?.at(-1)).toEqual(Array.from(new Uint8Array(12)));
  });
});
