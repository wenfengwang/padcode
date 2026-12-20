import type { AgentScope } from "@t3tools/client-runtime/agents/directory";
import { EnvironmentId } from "@t3tools/contracts";
import { FILE_TEXT_PREVIEW_MAX_BYTES } from "@t3tools/shared/filePreview";
import * as Option from "effect/Option";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const fake = vi.hoisted(() => ({
  read: vi.fn(),
  readStream: vi.fn(),
  write: vi.fn(),
  dispose: vi.fn(),
}));

vi.mock("../../state/agents", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    agentScopeAtom: Atom.family((id: EnvironmentId) =>
      Atom.make<AgentScope | null>(
        id === environmentId
          ? {
              userId: "preview-user",
              environmentId: id,
              role: "member",
              signal: new AbortController().signal,
              sessions: new Set<string>(),
            }
          : null,
      ),
    ),
  };
});
vi.mock("../../state/paddockClient", () => ({
  whenPaddockClient: () => new Promise(() => {}),

  readPaddockClient: () => ({
    agent: (environmentId: string) => ({
      files: {
        read: (...args: ReadonlyArray<unknown>) => fake.read(environmentId, ...args),
        readStream: (...args: ReadonlyArray<unknown>) => fake.readStream(environmentId, ...args),
      },
    }),
  }),
}));
vi.mock("../../state/paddockSessions", async () => {
  const reactivity = await import("effect/reactivity");
  return { agentSessionsAtom: () => reactivity.Atom.make(null) };
});
vi.mock("../../state/sandboxActivity", () => ({
  sandboxActivity: {
    observe: () => {},
    isAwake: async () => true,
    onAwake: () => () => {},
    userAction: () => {},
    reportFailure: () => false,
    status: () => ({ state: "awake" }),
    queueRead: (_environmentId: string, read: unknown) => read,
    lastValue: () => Option.none(),
    keepValue: () => {},
  },
}));
vi.mock("../../lib/attachmentDownload", () => ({
  writeAttachmentFileChunks: fake.write,
}));

import { useAgentFileCopy, useAgentFileDecodedText } from "./agentFilePreview";
import { MOBILE_FULL_FILE_MAX_BYTES, useFullFileText } from "./useFullFileText";

const environmentId = EnvironmentId.make("agt_mobile_preview");

const bytes = (text: string) => new TextEncoder().encode(text);
const streamOf = (data: Uint8Array) =>
  new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });

const cleanups: Array<() => void> = [];

function renderHook<T>(hook: () => T): {
  readonly current: () => T;
  readonly unmount: () => void;
} {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  let value: T;
  function Probe() {
    value = hook();
    return null;
  }
  act(() => root.render(<Probe />));
  let mounted = true;
  const unmount = () => {
    if (!mounted) return;
    mounted = false;
    act(() => root.unmount());
    container.remove();
  };
  cleanups.push(unmount);
  return { current: () => value, unmount };
}

beforeEach(() => {
  fake.read.mockReset();
  fake.readStream.mockReset();
  fake.write.mockReset();
  fake.dispose.mockReset();
  let copies = 0;
  fake.write.mockImplementation(
    async (input: { chunks: AsyncIterable<Uint8Array>; attachment: { name: string } }) => {
      for await (const _chunk of input.chunks);
      return {
        uri: `file:///cache/copy-${++copies}/${input.attachment.name}`,
        dispose: fake.dispose,
        share: async () => {},
      };
    },
  );
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
});

const served =
  (data: Uint8Array) =>
  (_environmentId: string, _path: string, p: { range: { start: number; end: number } }) => {
    const end = Math.min(p.range.end, data.length - 1);
    return Promise.resolve({
      data: data.slice(p.range.start, end + 1),
      size: data.length,
      range: { start: p.range.start, end },
    });
  };

it("copies a sandbox file into the cache and previews it from the file URI", async () => {
  fake.read.mockImplementation(served(bytes("png")));
  let revision = 0;
  const view = renderHook(() =>
    useAgentFileCopy({ environmentId, path: "/home/user/workspace/logo.png", revision }),
  );

  await vi.waitFor(() => expect(view.current().uri).toBe("file:///cache/copy-1/logo.png"));
  expect(fake.read).toHaveBeenCalledWith(
    environmentId,
    "/home/user/workspace/logo.png",
    { range: { start: 0, end: expect.any(Number) } },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
  expect(fake.write).toHaveBeenCalledWith(
    expect.objectContaining({ attachment: expect.objectContaining({ name: "logo.png" }) }),
  );
  expect(fake.dispose).not.toHaveBeenCalled();

  revision = 1;
  const next = renderHook(() =>
    useAgentFileCopy({ environmentId, path: "/home/user/workspace/logo.png", revision }),
  );
  await vi.waitFor(() => expect(next.current().uri).toBe("file:///cache/copy-2/logo.png"));
  vi.useFakeTimers();
  try {
    view.unmount();
    next.unmount();
    expect(fake.dispose).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(180_000);
    expect(fake.dispose).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("reports a failed copy instead of loading forever", async () => {
  fake.read.mockRejectedValue(new Error("gone"));
  const view = renderHook(() =>
    useAgentFileCopy({ environmentId, path: "/home/user/workspace/missing.mp4", revision: 0 }),
  );

  await vi.waitFor(() => expect(view.current()).toEqual({ uri: null, failed: true }));
});

it("reads nothing without a path", () => {
  const view = renderHook(() => useAgentFileCopy({ environmentId, path: null, revision: 0 }));

  expect(view.current()).toEqual({ uri: null, failed: false });
  expect(fake.read).not.toHaveBeenCalled();
});

it("decodes a non-UTF-8 file from a ranged read of its start", async () => {
  fake.readStream.mockResolvedValue(streamOf(bytes("plain text")));
  const view = renderHook(() =>
    useAgentFileDecodedText({ environmentId, path: "/home/user/workspace/gbk.txt", revision: 0 }),
  );

  await vi.waitFor(() => expect(view.current()._tag).toBe("Success"));
  expect(view.current()).toMatchObject({ value: { text: "plain text", truncated: false } });
  expect(fake.readStream).toHaveBeenCalledWith(
    environmentId,
    "/home/user/workspace/gbk.txt",
    { range: { start: 0, end: FILE_TEXT_PREVIEW_MAX_BYTES } },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});

it("reads a large text file's full text with one range read up to the cap", async () => {
  fake.read.mockResolvedValue({ data: bytes("whole file"), size: 10, range: null });
  const view = renderHook(() =>
    useFullFileText({ environmentId, absolutePath: "/home/user/workspace/big.log", revision: "a" }),
  );

  await vi.waitFor(() => expect(view.current()).toBe("whole file"));
  expect(fake.read).toHaveBeenCalledWith(
    environmentId,
    "/home/user/workspace/big.log",
    { range: { start: 0, end: MOBILE_FULL_FILE_MAX_BYTES - 1 } },
    expect.objectContaining({ signal: expect.any(AbortSignal) }),
  );
});

it("keeps the preview when the file grew past the cap", async () => {
  fake.read.mockResolvedValue({
    data: bytes("partial"),
    size: MOBILE_FULL_FILE_MAX_BYTES + 1,
    range: { start: 0, end: 6 },
  });
  const view = renderHook(() =>
    useFullFileText({
      environmentId,
      absolutePath: "/home/user/workspace/grew.log",
      revision: "a",
    }),
  );

  await vi.waitFor(() => expect(fake.read).toHaveBeenCalled());
  await act(async () => {});
  expect(view.current()).toBeNull();
});
