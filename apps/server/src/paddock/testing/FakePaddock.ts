/**
 * An in-memory stand-in for the Paddock client's sandbox primitives (exec, files, watch, PTYs),
 * installed with `setPaddockApiForTesting`. Tests script exec answers and push watch and PTY frames.
 */
import { setPaddockApiForTesting } from "@t3tools/provider-paddock/sandbox";

import type { ExecFrame, ExecRequest, WatchFrame } from "../sandboxRemote.ts";

type Paddock = NonNullable<Parameters<typeof setPaddockApiForTesting>[0]>;

// @effect-diagnostics-next-line extendsNativeError:off -- stands in for the SDK's PaddockError.
export class FakePaddockError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details: Record<string, unknown>;
  constructor(
    status: number,
    code: string,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

/** A pushable async iterable, ended by `end` or failed by `fail`. */
export class Channel<T> implements AsyncIterable<T> {
  readonly #queue: Array<T> = [];
  #wake: (() => void) | undefined;
  #done = false;
  #error: unknown;
  closed = false;

  push(value: T) {
    this.#queue.push(value);
    this.#wake?.();
  }
  end() {
    this.#done = true;
    this.#wake?.();
  }
  fail(error: unknown) {
    this.#error = error;
    this.#done = true;
    this.#wake?.();
  }
  close() {
    this.closed = true;
    this.end();
  }
  async *[Symbol.asyncIterator](): AsyncGenerator<T> {
    for (;;) {
      const next = this.#queue.shift();
      if (next !== undefined) {
        yield next;
        continue;
      }
      if (this.#done) {
        if (this.#error !== undefined) throw this.#error;
        return;
      }
      await new Promise<void>((resolve) => (this.#wake = resolve));
      this.#wake = undefined;
    }
  }
}

export interface ExecCall {
  readonly agentId: string;
  readonly request: ExecRequest;
  readonly stream: Channel<ExecFrame>;
}

type FakeFile = { data: Uint8Array; modifiedAt: string };

export class FakePaddock {
  readonly execs: Array<ExecCall> = [];
  readonly files = new Map<string, FakeFile>();
  readonly directories = new Set<string>(["/"]);
  readonly watches: Array<{
    agentId: string;
    path: string | undefined;
    stream: Channel<WatchFrame>;
  }> = [];
  readonly ptys = new Map<
    string,
    {
      request: unknown;
      state: "running" | "exited";
      exitCode: number | null;
      foreground?: { pid: number; name: string } | null;
    }
  >();
  readonly ptyCalls: Array<string> = [];
  /** Fails every PTY get, e.g. 503 while the sandbox sleeps. */
  ptyGetError: FakePaddockError | undefined;
  readonly connections: Array<{
    ptyId: string;
    frames: Channel<
      { type: "output"; data: Uint8Array } | { type: "exit"; exitCode: number | null }
    >;
    written: Array<string>;
    resized: Array<[number, number]>;
  }> = [];
  /** Answers an exec: frames pushed at once (ended by an exit frame), or undefined to drive it by hand. */
  onExec: (call: ExecCall) => ReadonlyArray<ExecFrame> | undefined = () => [
    { type: "exit", exitCode: 0, signal: null, durationMs: 1 },
  ];

  readonly #watchWaiters: Array<() => void> = [];

  /** The `index`th watch opened, once it is. */
  async watch(index: number) {
    while (this.watches.length <= index) {
      await new Promise<void>((resolve) => this.#watchWaiters.push(resolve));
    }
    return this.watches[index]!;
  }

  addFile(path: string, content: string | Uint8Array) {
    const data = typeof content === "string" ? new TextEncoder().encode(content) : content;
    this.files.set(path, { data, modifiedAt: "2026-01-01T00:00:00.000Z" });
    for (
      let dir = path.slice(0, path.lastIndexOf("/"));
      dir;
      dir = dir.slice(0, dir.lastIndexOf("/"))
    ) {
      this.directories.add(dir);
    }
  }

  #exec(agentId: string, request: ExecRequest): Channel<ExecFrame> {
    const stream = new Channel<ExecFrame>();
    const call = { agentId, request, stream };
    this.execs.push(call);
    const frames = this.onExec(call);
    if (frames) {
      for (const frame of frames) stream.push(frame);
      stream.end();
    }
    return stream;
  }

  #entry(path: string) {
    const file = this.files.get(path);
    return {
      path,
      type: file ? ("file" as const) : ("directory" as const),
      size: file?.data.length ?? 0,
      modifiedAt: file?.modifiedAt ?? "2026-01-01T00:00:00.000Z",
      mode: file ? "0644" : "0755",
      target: null,
      targetType: null,
    };
  }

  client(): Paddock {
    const fake = this;
    const children = (dir: string, recursive: boolean) =>
      [...fake.files.keys(), ...fake.directories]
        .filter((path) => path !== dir && path.startsWith(dir === "/" ? "/" : `${dir}/`))
        .filter((path) => recursive || !path.slice(dir === "/" ? 1 : dir.length + 1).includes("/"))
        .toSorted()
        .map((path) => fake.#entry(path));
    const api = {
      sandbox: {
        execStream: (agentId: string, request: ExecRequest) => fake.#exec(agentId, request),
        exec: async (agentId: string, request: ExecRequest) => {
          let stdout = "";
          let stderr = "";
          for await (const frame of fake.#exec(agentId, request)) {
            if (frame.type === "stdout") stdout += frame.data;
            else if (frame.type === "stderr") stderr += frame.data;
            else
              return {
                exitCode: frame.exitCode,
                signal: frame.signal,
                stdout,
                stderr,
                truncated: false,
                durationMs: 1,
              };
          }
          throw new Error("exec ended without exit");
        },
        watch: (agentId: string, options: { path?: string } = {}) => {
          const stream = new Channel<WatchFrame>();
          fake.watches.push({ agentId, path: options.path, stream });
          for (const wake of fake.#watchWaiters.splice(0)) wake();
          return stream;
        },
        pty: {
          open: async (
            _agentId: string,
            ptyId: string,
            request: { cols?: number; rows?: number },
          ) => {
            fake.ptyCalls.push(`open ${ptyId}`);
            const existing = fake.ptys.get(ptyId);
            if (existing && JSON.stringify(existing.request) !== JSON.stringify(request)) {
              throw new FakePaddockError(409, "conflict", "pty exists");
            }
            if (!existing) fake.ptys.set(ptyId, { request, state: "running", exitCode: null });
            const pty = fake.ptys.get(ptyId)!;
            return {
              id: ptyId,
              cols: request.cols ?? 80,
              rows: request.rows ?? 24,
              state: pty.state,
              exitCode: pty.exitCode,
              foreground: pty.foreground ?? null,
            };
          },
          get: async (_agentId: string, ptyId: string) => {
            fake.ptyCalls.push(`get ${ptyId}`);
            if (fake.ptyGetError) throw fake.ptyGetError;
            const pty = fake.ptys.get(ptyId);
            if (!pty) throw new FakePaddockError(404, "not_found", "no pty");
            const request = pty.request as { cols?: number; rows?: number };
            return {
              id: ptyId,
              cols: request.cols ?? 80,
              rows: request.rows ?? 24,
              state: pty.state,
              exitCode: pty.exitCode,
              foreground: pty.foreground ?? null,
            };
          },
          close: async (_agentId: string, ptyId: string) => {
            fake.ptyCalls.push(`close ${ptyId}`);
            fake.ptys.delete(ptyId);
            for (const connection of fake.connections) {
              if (connection.ptyId === ptyId) {
                connection.frames.push({ type: "exit", exitCode: null });
                connection.frames.end();
              }
            }
          },
          attach: async (_agentId: string, ptyId: string) => {
            fake.ptyCalls.push(`attach ${ptyId}`);
            const frames = new Channel<
              { type: "output"; data: Uint8Array } | { type: "exit"; exitCode: number | null }
            >();
            const connection = {
              ptyId,
              frames,
              written: [] as Array<string>,
              resized: [] as Array<[number, number]>,
            };
            fake.connections.push(connection);
            return {
              write: (data: string | Uint8Array) =>
                connection.written.push(
                  typeof data === "string" ? data : new TextDecoder().decode(data),
                ),
              resize: (cols: number, rows: number) => connection.resized.push([cols, rows]),
              close: () => frames.close(),
              [Symbol.asyncIterator]: () => frames[Symbol.asyncIterator](),
            };
          },
        },
      },
      files: {
        list: (_agentId: string, params: { path?: string; recursive?: boolean } = {}) => {
          const dir = params.path ?? "/";
          const run = async () => {
            if (fake.files.has(dir)) {
              throw new FakePaddockError(409, "conflict", `${dir}: not_a_directory`, {
                reason: "file_type",
              });
            }
            if (!fake.directories.has(dir))
              throw new FakePaddockError(404, "not_found", `no directory ${dir}`);
            return { data: children(dir, params.recursive ?? false), nextCursor: null };
          };
          return {
            // oxlint-disable-next-line unicorn/no-thenable -- the SDK's PageList is awaitable.
            then: (onFulfilled: never, onRejected: never) => run().then(onFulfilled, onRejected),
            async *[Symbol.asyncIterator]() {
              yield* (await run()).data;
            },
          };
        },
        read: async (
          _agentId: string,
          path: string,
          options: { range?: { start: number; end?: number } } = {},
        ) => {
          if (fake.directories.has(path)) {
            throw new FakePaddockError(409, "conflict", `${path}: directory`, {
              reason: "file_type",
            });
          }
          const file = fake.files.get(path);
          if (!file) throw new FakePaddockError(404, "not_found", `no file ${path}`);
          const range = options.range;
          if (range === undefined) return { data: file.data, size: file.data.length, range: null };
          if (file.data.length === 0)
            throw new FakePaddockError(416, "range_not_satisfiable", "empty");
          const end = Math.min(range.end ?? file.data.length - 1, file.data.length - 1);
          return {
            data: file.data.slice(range.start, end + 1),
            size: file.data.length,
            range: { start: range.start, end },
          };
        },
        write: async (_agentId: string, path: string, data: string | Uint8Array) => {
          fake.addFile(path, data);
          return fake.#entry(path);
        },
        delete: async (_agentId: string, path: string) => {
          if (!fake.files.delete(path) && !fake.directories.delete(path)) {
            throw new FakePaddockError(404, "not_found", `no file ${path}`);
          }
        },
      },
    };
    return api as unknown as Paddock;
  }

  /** Installs this fake as the server's Paddock client; returns the uninstall. */
  install(): () => void {
    setPaddockApiForTesting(this.client());
    return () => setPaddockApiForTesting(undefined);
  }
}

export const AGENT = "agt_01m916mtrrfwcarkf4fm4ngv5e";
export const ROOT = `/sandboxes/${AGENT}`;

/** The frames of a finished command. */
export const finished = (
  stdout: string,
  exitCode: number | null = 0,
  stderr = "",
): ReadonlyArray<ExecFrame> => [
  ...(stdout ? [{ type: "stdout" as const, data: stdout }] : []),
  ...(stderr ? [{ type: "stderr" as const, data: stderr }] : []),
  { type: "exit", exitCode, signal: exitCode === null ? "SIGKILL" : null, durationMs: 1 },
];
