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
      const preview = resolveMarkdownMediaPreview({ source });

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

  it("leaves an image or video in the agent's sandbox to the viewer to read", () => {
    const image = resolveMarkdownMediaPreview({
      source: "shots/shot.png#frame",
      cwd: "/home/user/workspace/app",
      threadRef,
    });
    expect(image?.images[0]).toMatchObject({
      src: null,
      srcFragment: "#frame",
      actionsSource: {
        asset: {
          environmentId: threadRef.environmentId,
          resource: {
            _tag: "media-file",
            threadId: threadRef.threadId,
            path: "/home/user/workspace/app/shots/shot.png",
            hostOnly: true,
          },
        },
      },
    });

    const video = resolveMarkdownMediaPreview({
      source: "demo.mp4#t=2",
      cwd: "/home/user/workspace/app",
      threadRef,
    });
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
