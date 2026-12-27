import type { FileWatchEvent } from "@paddockai/client";
import { ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import {
  AGENT_ID,
  ENVIRONMENT_ID,
  installAgentDirectory,
  paddockAgent,
} from "../../../test/paddockApp";
import { act, fakeTimers, render } from "../../../test/render";
import FilePreviewPanel from "./FilePreviewPanel";

const files = vi.hoisted(() => ({ read: vi.fn(), watch: vi.fn(), list: () => [] }));
const signAgentFileUrl = vi.hoisted(() => vi.fn<typeof import("~/padcodeApi").signAgentFileUrl>());
vi.mock(import("~/padcodeApi"), async (original) => ({
  ...(await original()),
  signAgentFileUrl,
  fetchAgents: async () => [paddockAgent(AGENT_ID, "workspace")],
}));
vi.mock(import("~/state/paddockClient"), async (original) => ({
  ...(await original()),
  readPaddockClient: () => ({ agent: () => ({ files }) }) as never,
}));

const cwd = "/home/user/workspace";
const threadRef = { environmentId: ENVIRONMENT_ID, threadId: ThreadId.make("ses_files") };
const panel = (path: string) => (
  <AppAtomRegistryProvider>
    <FilePreviewPanel
      environmentId={ENVIRONMENT_ID}
      threadRef={threadRef}
      composerDraftTarget={threadRef}
      cwd={cwd}
      relativePath={path}
      projectName="workspace"
      revealLine={null}
      revealRequestId={0}
      folderTrail={undefined}
      selectedFilePending={false}
      onOpenFile={vi.fn()}
      onNavigateFolder={vi.fn()}
      onPendingChange={vi.fn()}
    />
  </AppAtomRegistryProvider>
);

function setup() {
  const feeds = new Map<string, ReadableStreamDefaultController<FileWatchEvent>>();
  files.watch.mockReset().mockImplementation(({ path }: { path: string }) => {
    const events = new ReadableStream<FileWatchEvent>({
      start: (controller) => {
        feeds.set(path, controller);
      },
    });
    const controller = feeds.get(path)!;
    controller.enqueue({ kind: "resync" });
    return Object.assign(events, { close: () => controller.close() });
  });
  const contents = new Map<string, string>();
  signAgentFileUrl.mockReset().mockImplementation(async (_, { path }) => ({
    url: contents.get(path)!,
    expiresAt: "2099-01-01T00:00:00Z",
  }));
  const read = async (path: string) => {
    const data = new TextEncoder().encode(contents.get(path));
    return { data, size: data.length, range: { start: 0, end: data.length - 1 } };
  };
  files.read.mockReset().mockImplementation(read);
  const send = async (directory: string, event: FileWatchEvent) => {
    using _clock = fakeTimers();
    await act(async () => {
      feeds.get(directory)!.enqueue(event);
      await vi.advanceTimersByTimeAsync(250);
    });
  };
  return {
    contents,
    read,
    send,
    modify: (directory: string, path: string) =>
      send(directory, { kind: "change", change: "modified", path, to: null }),
  };
}

it("keeps an outside PDF mounted through unrelated writes and a slow resync, then loads replacement bytes", async () => {
  const { contents, read, send, modify } = setup();
  using _directory = await installAgentDirectory();
  using _native = vi.spyOn(navigator, "pdfViewerEnabled", "get").mockReturnValue(true);
  const path = "/mnt/data/report.pdf";
  contents.set(path, "%PDF-1.4\0one");
  await using screen = await render(panel(path));
  const frame = () => screen.container.querySelector("iframe");
  await vi.waitFor(() => expect(frame()?.src).toMatch(/^blob:/));
  const opened = frame()!;
  const initialReads = files.read.mock.calls.length;
  using revoked = vi.spyOn(URL, "revokeObjectURL");
  await modify(cwd, `${cwd}/log`);
  await modify("/mnt/data", "/mnt/data/other.pdf");
  expect(files.read).toHaveBeenCalledTimes(initialReads);
  expect(frame()).toBe(opened);

  const slow = Promise.withResolvers<void>();
  files.read.mockImplementationOnce(async () => {
    await slow.promise;
    return read(path);
  });
  await send("/mnt/data", { kind: "resync" });
  expect(files.read).toHaveBeenCalledTimes(initialReads + 1);
  expect(frame()).toBe(opened);
  await act(async () => slow.resolve());
  expect(frame()).toBe(opened);
  expect(revoked).not.toHaveBeenCalledWith(opened.src.split("#")[0]);

  contents.set(path, "%PDF-1.4\0two");
  await send("/mnt/data", {
    kind: "change",
    change: "moved",
    path: "/mnt/data/report.tmp",
    to: path,
  });
  await vi.waitFor(() => expect(frame()?.src).toMatch(/^blob:/));
  expect(frame()).not.toBe(opened);
  expect(revoked).toHaveBeenCalledWith(opened.src.split("#")[0]);
  const shown = async () => (await fetch(frame()!.src)).text();
  expect(await shown()).toBe(contents.get(path));

  const other = "/mnt/data/other.pdf";
  contents.set(other, "%PDF-1.4\0new");
  const opening = Promise.withResolvers<void>();
  files.read.mockImplementation(async (file: string) => {
    if (file === other) await opening.promise;
    return read(file);
  });
  await screen.rerender(panel(other));
  expect(frame()).toBeNull();
  await act(async () => opening.resolve());
  await vi.waitFor(() => expect(frame()?.src).toMatch(/^blob:/));
  expect(await shown()).toBe(contents.get(other));
  contents.set(path, "%PDF-1.4\0six");
  await modify("/mnt/data", path);
  await screen.rerender(panel(path));
  await vi.waitFor(() => expect(frame()?.src).toMatch(/^blob:/));
  expect(await shown()).toBe(contents.get(path));
});

const svg = (width: number) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="10"/>`;

// Two-frame, silent 16x16 WebMs, generated with ffmpeg's color source.
const blue12s =
  "data:video/webm;base64,GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZ0C/FUmpZqAq17GDD0JATYCETGF2ZldBhExhdmZEiYhAx3AAAAAAABZUrmvCrgEAAAAAAAA514EBc8WIAAAAAAAAAAGcgQAitZyDdW5kiIEAhoVWX1ZQOYOBASPjg4UBZaC8AOCJsIEQuoEQmoECH0O2dbDngQCjq4EAAICCSYNCAADwAPYAOCQcGEoAADBgAAAYf//+CFj/////kKB///9f8AAfQ7Z1meeCF3Cjk4EAAACGAECSnABQAAADYAAAQkA=";
const red13s =
  "data:video/webm;base64,GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZ0C/FUmpZqAq17GDD0JATYCETGF2ZldBhExhdmZEiYhAyWQAAAAAABZUrmvCrgEAAAAAAAA514EBc8WIAAAAAAAAAAGcgQAitZyDdW5kiIEAhoVWX1ZQOYOBASPjg4UBg24hAOCJsIEQuoEQmoECH0O2dbDngQCjq4EAAICCSYNCAADwAPYAOCQcGEoAADBgAAAQv//3Ha////9f3/////IqwAAfQ7Z1meeCGWSjk4EAAACGAECSnABQAAADYAAAQkA=";

it("updates only the changed media in a rendered Markdown file, sharing the document's watch", async () => {
  const { contents, modify } = setup();
  using _directory = await installAgentDirectory();
  const markdownKey = "t3code.renderMarkdown";
  const previous = localStorage.getItem(markdownKey);
  localStorage.setItem(markdownKey, "true");
  using _preference = {
    [Symbol.dispose]() {
      if (previous === null) localStorage.removeItem(markdownKey);
      else localStorage.setItem(markdownKey, previous);
    },
  };
  const document = `${cwd}/docs/guide.md`;
  const a = `${cwd}/docs/one.svg`;
  const b = `${cwd}/docs/two.svg`;
  const clip = `${cwd}/docs/clip.webm`;
  const other = `${cwd}/docs/other.webm`;
  contents.set(
    document,
    "![one](one.svg)\n\n![two](two.svg)\n\n![clip](clip.webm)\n\n![again](./clip.webm#t=1)\n\n![other](other.webm)",
  );
  contents.set(a, svg(10));
  contents.set(b, svg(20));
  contents.set(clip, blue12s);
  contents.set(other, blue12s);
  await using screen = await render(<div className="flex h-96 w-96">{panel("docs/guide.md")}</div>);
  const image = screen.getByAltText("one");
  await vi.waitFor(() => expect(image.query()).toHaveProperty("naturalWidth", 10));
  await vi.waitFor(() =>
    expect(screen.getByAltText("two").query()).toHaveProperty("naturalWidth", 20),
  );
  const first = screen.getByLabelText("clip").element() as HTMLVideoElement;
  const again = screen.getByLabelText("again").element() as HTMLVideoElement;
  const neighbor = screen.getByLabelText("other").element() as HTMLVideoElement;
  await vi.waitFor(() => expect(first.duration).toBe(12));
  await vi.waitFor(() => expect(again.duration).toBe(12));
  await act(async () => {
    first.muted = true;
    again.muted = true;
    await first.play();
    first.pause();
    first.currentTime = 3;
    await again.play();
  });
  const reads = () => files.read.mock.calls.map(([path]) => path).sort();
  const signed = () => signAgentFileUrl.mock.calls.map(([, { path }]) => path).sort();
  expect(reads()).toEqual([document, a, b]);
  await modify(cwd, `${cwd}/log`);
  expect(reads()).toEqual([document, a, b]);
  contents.set(a, svg(40));
  await modify(cwd, a);
  await vi.waitFor(() => expect(image.query()).toHaveProperty("naturalWidth", 40));
  expect(reads()).toEqual([document, a, a, b]);
  expect(signed()).toEqual([clip, other]);
  expect(first.currentTime).toBe(3);
  expect(again.paused).toBe(false);

  contents.set(clip, red13s);
  await modify(cwd, clip);
  await vi.waitFor(() => expect(first.duration).toBe(13));
  expect(first.paused).toBe(true);
  expect(again.duration).toBe(12);
  expect(again.paused).toBe(false);
  again.pause();
  await vi.waitFor(() => expect(again.duration).toBe(13));
  expect(again.paused).toBe(true);
  expect(again.src).toMatch(/#t=1$/);
  expect(screen.getByLabelText("other").element()).toBe(neighbor);
  expect(signed()).toEqual([clip, clip, other]);
  expect(reads()).toEqual([document, a, a, b]);
  expect(files.watch).toHaveBeenCalledTimes(1);
});

it("does not reopen the cached first revision after switching files with the workspace watch still running", async () => {
  const { contents, modify } = setup();
  using _directory = await installAgentDirectory();
  const a = `${cwd}/one.svg`;
  const b = `${cwd}/two.svg`;
  contents.set(a, svg(10));
  contents.set(b, svg(30));
  await using screen = await render(panel("one.svg"));
  const shown = (width: number) =>
    vi.waitFor(() => expect(screen.container.querySelector("img")?.naturalWidth).toBe(width));
  await shown(10);
  contents.set(a, svg(20));
  await modify(cwd, a);
  await shown(20);
  await screen.rerender(panel("two.svg"));
  await shown(30);
  contents.set(a, svg(40));
  await modify(cwd, a);
  await screen.rerender(panel("one.svg"));
  await shown(40);
  expect(files.watch).toHaveBeenCalledTimes(1);
});
