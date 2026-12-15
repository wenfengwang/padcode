import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { buildExpandedImagePreview, resolveMarkdownMediaPreview } from "./ExpandedImagePreview";

describe("resolveMarkdownMediaPreview", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each([
    ["t3code:", "https:"],
    ["t3code-dev:", "https:"],
    ["http:", "http:"],
    ["https:", "https:"],
  ])(
    "resolves protocol-relative media on %s without changing its source",
    async (pageProtocol, mediaProtocol) => {
      vi.stubGlobal("window", { location: { protocol: pageProtocol } });
      const source = "//cdn.example.com/recording.mp4?token=a%2FB&v=1#t=2";
      const preview = await resolveMarkdownMediaPreview({
        source,
        readUrl: async () => {
          throw new Error("Remote media must not read a sandbox file.");
        },
      });

      expect(preview?.images[0]).toMatchObject({
        src: `${mediaProtocol}${source}`,
        originalUrl: source,
        actionsSource: {
          src: `${mediaProtocol}${source}`,
          reference: { kind: "url", url: source },
        },
      });
    },
  );
});

describe("resolveMarkdownMediaPreview of a workspace file", () => {
  const threadRef = {
    environmentId: EnvironmentId.make("agt_1"),
    threadId: ThreadId.make("ses_1"),
  };

  it("reads an image from the agent's sandbox and leaves a video to the viewer", async () => {
    const readUrl = vi.fn(async () => "blob:shot");
    const image = await resolveMarkdownMediaPreview({
      source: "shots/shot.png#frame",
      cwd: "/home/user/workspace/app",
      threadRef,
      readUrl,
    });
    const resource = {
      _tag: "media-file",
      threadId: threadRef.threadId,
      path: "/home/user/workspace/app/shots/shot.png",
      hostOnly: true,
    };
    expect(readUrl).toHaveBeenCalledWith(threadRef.environmentId, resource);
    expect(image?.images[0]).toMatchObject({
      src: "blob:shot#frame",
      actionsSource: { asset: { environmentId: threadRef.environmentId, resource } },
    });

    readUrl.mockClear();
    const video = await resolveMarkdownMediaPreview({
      source: "demo.mp4#t=2",
      cwd: "/home/user/workspace/app",
      threadRef,
      readUrl,
    });
    expect(readUrl).not.toHaveBeenCalled();
    expect(video?.images[0]).toMatchObject({
      src: null,
      type: "video",
      srcFragment: "#t=2",
      actionsSource: {
        asset: {
          environmentId: threadRef.environmentId,
          resource: { _tag: "media-file", path: "/home/user/workspace/app/demo.mp4" },
        },
      },
    });
  });
});

describe("buildExpandedImagePreview", () => {
  it("keeps MIME type for stored images without a filename extension", () => {
    const preview = buildExpandedImagePreview(
      [
        {
          type: "image",
          id: "heic-1",
          name: "photo",
          mimeType: "image/heic",
          sizeBytes: 3,
          previewUrl: "blob:heic",
        },
      ],
      "heic-1",
    );
    expect(preview?.images[0]).toMatchObject({
      name: "photo",
      mimeType: "image/heic",
      src: "blob:heic",
    });
  });
});
