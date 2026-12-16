import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { markdownTree } from "~/markdown/wordsHast";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import { ChatMarkdownAssetImage, markdownImageCopy } from "./ChatMarkdownMedia";

// Every read of the image file from the sandbox is one load of its Blob URL.
const assetQuery = vi.hoisted(() => ({ mints: 0 }));
// The sandbox tracker reads every agent's state from the agent list.
vi.mock(import("~/padcodeApi"), async (original) => ({
  ...(await original()),
  fetchAgents: async () =>
    [{ id: "environment-1", metadata: {}, grants: [], sandbox: { state: "awake" } }] as never,
}));
vi.mock(import("~/state/paddockClient"), async (original) => {
  const gif = Uint8Array.from(
    atob("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7"),
    (char) => char.charCodeAt(0),
  );
  return {
    ...(await original()),
    readPaddockClient: () =>
      ({
        agent: () => ({
          get: async () => ({ sandbox: { state: "awake" } }),
          files: {
            read: async () => {
              assetQuery.mints += 1;
              return { data: gif, size: gif.length, range: { start: 0, end: gif.length - 1 } };
            },
          },
        }),
      }) as never,
  };
});
vi.mock(import("~/state/agentFiles"), async (original) => ({
  ...(await original()),
  useAgentFilesAccess: () => ({
    canReadFiles: true,
    canWriteFiles: true,
    canOperateThreads: true,
    canUseTerminal: true,
    canReadUsage: true,
    isPending: false,
    error: null,
  }),
}));

describe("ChatMarkdownAssetImage", () => {
  it("does not re-mint an unchanged workspace image's URL on remount", async () => {
    assetQuery.mints = 0;
    const image = (
      <ChatMarkdownAssetImage
        environmentId={EnvironmentId.make("environment-1")}
        resource={{
          _tag: "workspace-file",
          threadId: ThreadId.make("thread-1"),
          path: "docs/diagram.png",
        }}
        alt="diagram"
        workspaceMutationId="mutation-1"
      />
    );

    {
      await using screen = await render(image);
      await expect.element(screen.getByRole("img", { name: "diagram" })).toBeInTheDocument();
    }
    expect(assetQuery.mints).toBe(1);

    await using screen = await render(<ChatMarkdownAssetImage {...image.props} />);
    await expect.element(screen.getByRole("img", { name: "diagram" })).toBeInTheDocument();
    expect(assetQuery.mints).toBe(1);
  });
});

describe("markdownImageCopy", () => {
  it("copies an image whose path has a space as Markdown that is still that image", () => {
    // Raw HTML <img> and <picture> sources reach the copy with the space unencoded.
    const copied = markdownImageCopy("Shot", "/work/my shot.png", undefined);
    const [block] = markdownTree(copied).children;
    const images =
      block?.type === "element" && block.tagName === "p"
        ? block.children.filter((node) => node.type === "element" && node.tagName === "img")
        : [];
    expect(
      images.map((image) => image.type === "element" && decodeURI(String(image.properties.src))),
    ).toEqual(["/work/my shot.png"]);
  });
});
