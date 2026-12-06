// @effect-diagnostics nodeBuiltinImport:off -- hashing for PTY ids, no I/O.
// @effect-diagnostics globalTimers:off -- Promise-side reattach backoff.
import * as NodeCrypto from "node:crypto";

/**
 * `PtyAdapter` routing (plan §3.2): a terminal with a sandbox cwd is a Paddock PTY whose id comes
 * from T3's thread and terminal ids, so a PTY that outlived the server is attached again and its
 * scrollback redraws the screen. The pid is synthetic, so `foreground` reads the PTY's foreground
 * process from Paddock. Other terminals use the wrapped adapter.
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as PtyAdapter from "@t3tools/shared/PtyAdapter";

import * as ServerConfig from "../config.ts";
import { paddockApi, parseSandboxPath, remoteEnv, type PtyConnection } from "./sandboxRemote.ts";

const SCROLLBACK_BYTES = 1024 * 1024;
const REATTACH_ATTEMPTS = 5;

const SIGNALS: Record<string, number> = { SIGHUP: 1, SIGINT: 2, SIGKILL: 9, SIGTERM: 15 };

/** A Paddock PTY id (1 to 64 of `[A-Za-z0-9_-]`) for a T3 terminal. */
export function ptyIdFor(terminalKey: string): string {
  const readable = terminalKey.replace(/[^A-Za-z0-9_-]+/g, "-").slice(0, 32);
  const digest = NodeCrypto.createHash("sha256").update(terminalKey).digest("hex").slice(0, 24);
  return `t3-${readable}-${digest}`.slice(0, 64);
}

const statusOf = (cause: unknown) => (cause as { status?: unknown } | undefined)?.status;

/** Closes in flight, by PTY: a restart opens the same id only after its close finished. */
const closing = new Map<string, Promise<void>>();

let nextPid = 2_100_000_000;

class PaddockPtyProcess implements PtyAdapter.PtyProcess {
  readonly pid = nextPid++;
  readonly #agentId: string;
  readonly #ptyId: string;
  readonly #dataListeners = new Set<(data: string) => void>();
  readonly #exitListeners = new Set<(event: PtyAdapter.PtyExitEvent) => void>();
  #connection: PtyConnection;
  #decoder = new TextDecoder("utf-8");
  #received = 0;
  #exit: PtyAdapter.PtyExitEvent | undefined;
  #killed = false;
  #buffered: Array<string> = [];

  constructor(agentId: string, ptyId: string, connection: PtyConnection) {
    this.#agentId = agentId;
    this.#ptyId = ptyId;
    this.#connection = connection;
    void this.#pump(0);
  }

  async #pump(skip: number): Promise<void> {
    let toSkip = skip;
    try {
      for await (const frame of this.#connection) {
        if (frame.type === "exit") {
          this.#finish({
            exitCode: frame.exitCode ?? 0,
            signal: frame.exitCode === null ? 1 : null,
          });
          return;
        }
        let data = frame.data;
        if (toSkip > 0) {
          const dropped = Math.min(toSkip, data.length);
          toSkip -= dropped;
          data = data.subarray(dropped);
          if (data.length === 0) continue;
        }
        this.#received += data.length;
        this.#emit(this.#decoder.decode(data, { stream: true }));
      }
    } catch {
      // A dropped connection: attach again below.
    }
    if (this.#exit !== undefined || this.#killed) {
      this.#finish({ exitCode: 0, signal: SIGNALS.SIGHUP ?? 1 });
      return;
    }
    for (let attempt = 0; attempt < REATTACH_ATTEMPTS; attempt += 1) {
      try {
        const pty = await paddockApi().sandbox.pty.get(this.#agentId, this.#ptyId);
        if (pty.state === "exited") {
          this.#finish({ exitCode: pty.exitCode ?? 0, signal: null });
          return;
        }
        this.#connection = await paddockApi().sandbox.pty.attach(this.#agentId, this.#ptyId);
        // The scrollback replays output T3 already showed.
        return this.#pump(Math.min(this.#received, SCROLLBACK_BYTES));
      } catch (cause) {
        if (statusOf(cause) === 404) break;
        await new Promise((resolve) => setTimeout(resolve, 500 * 2 ** attempt));
      }
    }
    this.#finish({ exitCode: 1, signal: null });
  }

  #emit(data: string) {
    if (data.length === 0) return;
    if (this.#dataListeners.size === 0) {
      this.#buffered.push(data);
      return;
    }
    for (const listener of this.#dataListeners) listener(data);
  }

  #finish(event: PtyAdapter.PtyExitEvent) {
    if (this.#exit !== undefined) return;
    const tail = this.#decoder.decode();
    if (tail) this.#emit(tail);
    this.#exit = event;
    for (const listener of this.#exitListeners) listener(event);
  }

  async foreground(): Promise<string | null> {
    if (this.#exit !== undefined) return null;
    try {
      const pty = await paddockApi().sandbox.pty.get(this.#agentId, this.#ptyId);
      return pty.foreground === null ? null : pty.foreground.name;
    } catch (cause) {
      // Asleep: nothing runs in the sandbox, and the read neither wakes nor holds it.
      if (statusOf(cause) === 503) return null;
      throw cause;
    }
  }

  write(data: string | Buffer): void {
    if (this.#exit !== undefined) return;
    try {
      this.#connection.write(typeof data === "string" ? data : new Uint8Array(data));
    } catch {
      // The connection is being replaced; input typed meanwhile is lost, as on a real hangup.
    }
  }

  resize(cols: number, rows: number): void {
    if (this.#exit !== undefined) return;
    try {
      this.#connection.resize(cols, rows);
    } catch {
      // As for write.
    }
  }

  kill(signal?: string): void {
    if (this.#killed) return;
    this.#killed = true;
    const key = `${this.#agentId}/${this.#ptyId}`;
    const closed = paddockApi()
      .sandbox.pty.close(this.#agentId, this.#ptyId)
      .catch(() => undefined)
      .finally(() => {
        if (closing.get(key) === closed) closing.delete(key);
        this.#connection.close();
        this.#finish({ exitCode: 0, signal: SIGNALS[signal ?? "SIGHUP"] ?? 1 });
      });
    closing.set(key, closed);
  }

  onData(callback: (data: string) => void): () => void {
    this.#dataListeners.add(callback);
    if (this.#buffered.length > 0) {
      const buffered = this.#buffered;
      this.#buffered = [];
      for (const data of buffered) callback(data);
    }
    return () => {
      this.#dataListeners.delete(callback);
    };
  }

  onExit(callback: (event: PtyAdapter.PtyExitEvent) => void): () => void {
    if (this.#exit !== undefined) {
      callback(this.#exit);
      return () => {};
    }
    this.#exitListeners.add(callback);
    return () => {
      this.#exitListeners.delete(callback);
    };
  }
}

/** Opens (or finds) the sandbox PTY of a terminal and attaches to it. */
const openRemote = async (
  agentId: string,
  input: PtyAdapter.PtySpawnInput,
  cwd: string,
): Promise<PaddockPtyProcess> => {
  const api = paddockApi().sandbox.pty;
  const ptyId = ptyIdFor(input.terminalKey ?? `${agentId}:${cwd}:${NodeCrypto.randomUUID()}`);
  await closing.get(`${agentId}/${ptyId}`);
  const request = {
    command: [input.shell, ...(input.args ?? [])],
    cwd,
    cols: input.cols,
    rows: input.rows,
    env: { ...remoteEnv(input.env, agentId), TERM: "xterm-256color" },
  };
  let pty = await api.open(agentId, ptyId, request).catch(async (cause: unknown) => {
    // It exists with another request (a resized terminal): use it if it still runs.
    if (statusOf(cause) !== 409) throw cause;
    return api.get(agentId, ptyId);
  });
  if (pty.state === "exited") {
    await api.close(agentId, ptyId).catch(() => undefined);
    pty = await api.open(agentId, ptyId, request);
  }
  const connection = await api.attach(agentId, ptyId);
  if (pty.cols !== input.cols || pty.rows !== input.rows) connection.resize(input.cols, input.rows);
  return new PaddockPtyProcess(agentId, ptyId, connection);
};

const make = Effect.gen(function* () {
  const local = yield* PtyAdapter.PtyAdapter;
  // Under the Padcode router, terminals run only in Paddock sandboxes (see routerMode.ts).
  const localAllowed = (yield* ServerConfig.ServerConfig).routerSecret === undefined;
  return PtyAdapter.PtyAdapter.of({
    spawn: Effect.fn("PaddockPtyAdapter.spawn")(function* (input) {
      const location = parseSandboxPath(input.cwd);
      if (location === undefined) {
        if (localAllowed) return yield* local.spawn(input);
        return yield* new PtyAdapter.PtySpawnError({
          adapter: "paddock",
          shell: input.shell,
          cause: new Error("Terminals run only in a Paddock sandbox here."),
        });
      }
      return yield* Effect.tryPromise({
        try: () => openRemote(location.agentId, input, location.path),
        catch: (cause) =>
          new PtyAdapter.PtySpawnError({ adapter: "paddock", shell: input.shell, cause }),
      });
    }),
  });
});

/** Wraps the provided adapter: terminals in a sandbox project are Paddock PTYs. */
export const layer = Layer.effect(PtyAdapter.PtyAdapter, make);
