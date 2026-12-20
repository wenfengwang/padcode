import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { installAgentDirectory } from "../../../test/paddockApp";
import { MISSING_FILE_ACCESS_MESSAGE } from "@t3tools/client-runtime/state/assets";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { markdownTree } from "~/markdown/wordsHast";
import { describe, expect, it, vi } from "vite-plus/test";

import { render } from "../../../test/render";
import ChatMarkdown from "../ChatMarkdown";
import { ChatMarkdownAssetImage, markdownImageCopy } from "./ChatMarkdownMedia";

const reads = vi.hoisted(() => [] as string[]);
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
            read: async (path: string) => {
              reads.push(path);
              return { data: gif, size: gif.length, range: { start: 0, end: gif.length - 1 } };
            },
          },
        }),
      }) as never,
  };
});
vi.mock(import("~/state/agentFiles"), async (original) => ({
  ...(await original()),
  useAgentFilesAccess: (environmentId) => ({
    canReadFiles: environmentId !== "denied",
    canWriteFiles: true,
    canOperateThreads: true,
    canUseTerminal: true,
    canReadUsage: true,
    isPending: false,
    error: null,
  }),
}));

describe("ChatMarkdownAssetImage", () => {
  it("loads a sandbox image through the thread's file cache only with read access", async () => {
    using _directory = await installAgentDirectory();
    reads.length = 0;
    const text = '![Sample](sandbox:/mnt/data/sample%20%252F%23%3F.png?v=1%2F2#layer "Preview")';
    const message = (environmentId?: string, markdown = text) => (
      <AppAtomRegistryProvider>
        <ChatMarkdown
          cwd={undefined}
          text={markdown}
          threadRef={
            environmentId
              ? {
                  environmentId: EnvironmentId.make(environmentId),
                  threadId: ThreadId.make("thread-1"),
                }
              : undefined
          }
        />
      </AppAtomRegistryProvider>
    );
    await using screen = await render(message("environment-1"));
    const image = screen.getByAltText("Sample");
    await expect.element(image).toHaveAttribute("data-markdown-copy", text);
    const src = image.element().getAttribute("src");
    expect(src).toMatch(/^blob:.*#layer$/);
    await screen.rerender(message("environment-1", text.replace("sandbox:", "")));
    await expect.element(image).toHaveAttribute("src", src!);
    await screen.rerender(message("denied"));
    expect(screen.getByRole("alert").element().textContent).toContain(MISSING_FILE_ACCESS_MESSAGE);
    expect(screen.container.querySelector("img")).toBeNull();
    await screen.rerender(message());
    expect(screen.container.querySelector("img")).toBeNull();
    expect(reads).toEqual(["/mnt/data/sample %2F#?.png"]);
  });

  it("does not re-mint an unchanged workspace image's URL on remount", async () => {
    using _directory = await installAgentDirectory();
    reads.length = 0;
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
      await using screen = await render(<AppAtomRegistryProvider>{image}</AppAtomRegistryProvider>);
      await expect.element(screen.getByRole("img", { name: "diagram" })).toBeInTheDocument();
    }
    expect(reads).toHaveLength(1);

    await using screen = await render(
      <AppAtomRegistryProvider>
        <ChatMarkdownAssetImage {...image.props} />
      </AppAtomRegistryProvider>,
    );
    await expect.element(screen.getByRole("img", { name: "diagram" })).toBeInTheDocument();
    expect(reads).toHaveLength(1);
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
