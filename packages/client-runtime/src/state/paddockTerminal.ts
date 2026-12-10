import { PaddockError, type PaddockClient, type Terminal } from "@paddockai/client";
import type {
  EnvironmentId,
  TerminalAttachStreamEvent,
  TerminalSessionSnapshot,
  TerminalSummary,
} from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { AtomCommand } from "./runtime.ts";
import {
  applyTerminalAttachStreamEvent,
  nextTerminalAttachSeedState,
  type TerminalBufferState,
} from "./terminalSession.ts";

const THREAD_SEPARATOR = "--";
const METADATA_POLL = Duration.seconds(3);
const UNFOCUSED_METADATA_POLL = Duration.seconds(30);

export class PaddockTerminalError extends Schema.TaggedError<PaddockTerminalError>()(
  "PaddockTerminalError",
  {
    status: Schema.Number,
    message: Schema.String,
  },
) {}

export interface PaddockTerminalTarget {
  readonly threadId: string;
  readonly terminalId: string;
}

export interface PaddockTerminalLaunch extends PaddockTerminalTarget {
  /** Null or absent: the sandbox workspace. */
  readonly cwd?: string | null | undefined;
  readonly env?: Record<string, string> | undefined;
  readonly cols?: number | undefined;
  readonly rows?: number | undefined;
}

export interface PaddockTerminalWrite extends PaddockTerminalTarget {
  readonly data: string;
  /** `data` holds one byte per UTF-16 code unit. */
  readonly binary?: boolean | undefined;
}

export interface PaddockTerminalResize extends PaddockTerminalTarget {
  readonly cols: number;
  readonly rows: number;
}

export type PaddockTerminalClose = PaddockTerminalTarget;

export interface PaddockTerminalMetadataFeed {
  readonly terminals: ReadonlyArray<TerminalSummary>;
  readonly snapshotId: string;
}

type Target<Input> = { readonly environmentId: EnvironmentId; readonly input: Input };

/** A thread's terminals share the agent's sandbox, so the Paddock id carries the thread. */
export function paddockTerminalId(target: PaddockTerminalTarget): string {
  return `${target.threadId}${THREAD_SEPARATOR}${target.terminalId}`;
}

export function threadTerminalOf(id: string): PaddockTerminalTarget | null {
  const at = id.indexOf(THREAD_SEPARATOR);
  if (at <= 0 || at + THREAD_SEPARATOR.length >= id.length) return null;
  return { threadId: id.slice(0, at), terminalId: id.slice(at + THREAD_SEPARATOR.length) };
}

export function paddockTerminalSummary(terminal: Terminal): TerminalSummary | null {
  const target = threadTerminalOf(terminal.id);
  if (target === null) return null;
  return {
    threadId: target.threadId,
    terminalId: target.terminalId,
    cwd: terminal.cwd,
    worktreePath: null,
    status: terminal.state,
    pid: null,
    exitCode: terminal.exitCode,
    exitSignal: null,
    hasRunningSubprocess: terminal.state === "running" && terminal.foreground !== null,
    label: terminal.foreground?.name ?? "",
    updatedAt: terminal.createdAt,
  };
}

function terminalSnapshot(
  terminal: Terminal,
  target: PaddockTerminalTarget,
): TerminalSessionSnapshot {
  return {
    threadId: target.threadId,
    terminalId: target.terminalId,
    cwd: terminal.cwd,
    worktreePath: null,
    status: terminal.state,
    pid: null,
    supportsConditionalWrites: false,
    history: "",
    exitCode: terminal.exitCode,
    exitSignal: null,
    label: terminal.foreground?.name ?? "",
    updatedAt: terminal.createdAt,
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0 ? error.message : String(error);
}

function toTerminalError(error: unknown): PaddockTerminalError {
  return new PaddockTerminalError({
    status: PaddockError.is(error) ? error.status : 0,
    message: errorMessage(error),
  });
}

function isConflict(error: unknown): boolean {
  return PaddockError.is(error) && error.status === 409;
}

function isNotFound(error: unknown): boolean {
  return PaddockError.is(error) && error.status === 404;
}

interface TerminalChannel {
  readonly write: (data: Uint8Array | string) => void;
  readonly resize: (cols: number, rows: number) => void;
}

/** The open socket of one terminal's attaches, and what was sent before it opened. */
interface LiveTerminal {
  channel: TerminalChannel | null;
  attaches: number;
  readonly pendingWrites: Array<Uint8Array | string>;
  pendingSize: { readonly cols: number; readonly rows: number } | null;
}

/**
 * Terminals of an agent's sandbox on Paddock (`agt.terminals.*`), keyed for the UI by
 * (thread, terminal) like the T3 terminal atoms: the agent is the environment and the
 * Paddock terminal id joins the thread id and the terminal id.
 */
export function createPaddockTerminalAtoms(client: () => PaddockClient) {
  const live = new Map<string, LiveTerminal>();
  const opening = new Map<string, Promise<unknown>>();
  const liveKey = (agentId: string, id: string) => `${agentId}\n${id}`;
  const liveTerminal = (key: string): LiveTerminal => {
    let entry = live.get(key);
    if (!entry) {
      entry = { channel: null, attaches: 0, pendingWrites: [], pendingSize: null };
      live.set(key, entry);
    }
    return entry;
  };

  const focused = new Map<string, number>();
  const pollDelay = (agentId: string) =>
    Effect.sync(() => (focused.has(agentId) ? METADATA_POLL : UNFOCUSED_METADATA_POLL));

  // Paddock has no change feed for terminals, so the list is polled while someone reads it:
  // often for an agent on screen (focus), rarely for the others.
  const metadataFeed = Atom.family((agentId: string) =>
    Atom.make(
      Stream.fromEffectSchedule(
        Effect.tryPromise({
          try: (signal) => client().agent(agentId).terminals.list({ signal }),
          catch: toTerminalError,
        }).pipe(
          Effect.map((terminals): PaddockTerminalMetadataFeed | null => ({
            terminals: terminals.flatMap((terminal) => {
              const summary = paddockTerminalSummary(terminal);
              return summary === null ? [] : [summary];
            }),
            snapshotId: agentId,
          })),
          Effect.orElseSucceed(() => null),
        ),
        Schedule.spaced(METADATA_POLL).pipe(Schedule.modifyDelay(() => pollDelay(agentId))),
      ).pipe(Stream.filter((feed): feed is PaddockTerminalMetadataFeed => feed !== null)),
    ).pipe(Atom.withLabel(`paddock-terminal:metadata:${agentId}`)),
  );
  const metadataSummaries = Atom.family((agentId: string) =>
    Atom.mapResult(metadataFeed(agentId), ({ terminals }) => terminals),
  );
  const reload = (registry: AtomRegistry.AtomRegistry, agentId: string) =>
    registry.refresh(metadataFeed(agentId));
  const focus = (registry: AtomRegistry.AtomRegistry, agentId: string) => {
    const count = focused.get(agentId) ?? 0;
    focused.set(agentId, count + 1);
    if (count === 0) reload(registry, agentId);
    return () => {
      const left = (focused.get(agentId) ?? 1) - 1;
      if (left > 0) focused.set(agentId, left);
      else focused.delete(agentId);
    };
  };

  const openTerminal = async (agentId: string, launch: PaddockTerminalLaunch) => {
    const terminals = client().agent(agentId).terminals;
    const id = paddockTerminalId(launch);
    await opening.get(liveKey(agentId, id))?.catch(() => undefined);
    const request = {
      ...(launch.cwd ? { cwd: launch.cwd } : {}),
      ...(launch.env ? { env: launch.env } : {}),
      ...(launch.cols !== undefined ? { cols: launch.cols } : {}),
      ...(launch.rows !== undefined ? { rows: launch.rows } : {}),
    };
    try {
      return await terminals.open(id, request);
    } catch (error) {
      if (!isConflict(error)) throw error;
      return await terminals.get(id);
    }
  };

  const attachFamily = Atom.family((key: string) => {
    const [agentId, launch] = JSON.parse(key) as [string, PaddockTerminalLaunch];
    const target = { threadId: launch.threadId, terminalId: launch.terminalId };
    return Atom.make((get): AsyncResult.AsyncResult<TerminalBufferState, unknown> => {
      const controller = new AbortController();
      const signal = controller.signal;
      const id = paddockTerminalId(target);
      const entryKey = liveKey(agentId, id);
      const entry = liveTerminal(entryKey);
      entry.attaches += 1;
      let channel: TerminalChannel | null = null;
      let state = nextTerminalAttachSeedState();
      const apply = (event: TerminalAttachStreamEvent) => {
        if (signal.aborted) return;
        state = applyTerminalAttachStreamEvent(state, event);
        get.setSelf(AsyncResult.success(state));
      };
      const run = async () => {
        const terminal = await openTerminal(agentId, launch);
        if (signal.aborted) return;
        apply({ type: "snapshot", snapshot: terminalSnapshot(terminal, target) });
        if (terminal.state === "exited") {
          apply({ type: "exited", ...target, exitCode: terminal.exitCode, exitSignal: null });
          return;
        }
        const connection = client().agent(agentId).terminals.attach(id, { signal });
        const opened: TerminalChannel = {
          write: (data) => connection.write(data),
          resize: (cols, rows) => connection.resize(cols, rows),
        };
        let decoder = new TextDecoder();
        const open = () => {
          if (channel === opened && entry.channel === opened) return;
          channel = opened;
          entry.channel = opened;
          if (entry.pendingSize) opened.resize(entry.pendingSize.cols, entry.pendingSize.rows);
          entry.pendingSize = null;
          for (const data of entry.pendingWrites.splice(0)) opened.write(data);
        };
        for await (const message of connection) {
          if (message.kind === "output") {
            open();
            const data = decoder.decode(message.data, { stream: true });
            if (data.length > 0) apply({ type: "output", ...target, data });
          } else if (message.kind === "exit") {
            const rest = decoder.decode();
            if (rest.length > 0) apply({ type: "output", ...target, data: rest });
            apply({ type: "exited", ...target, exitCode: message.exitCode, exitSignal: null });
            return;
          } else if (message.state === "open") {
            decoder = new TextDecoder();
            apply({ type: "snapshot", snapshot: terminalSnapshot(terminal, target) });
            open();
          } else {
            if (entry.channel === channel) entry.channel = null;
            channel = null;
          }
        }
        if (entry.channel === channel) entry.channel = null;
        channel = null;
        apply({ type: "closed", ...target });
      };
      void run().then(
        () => {
          if (!signal.aborted) reload(get.registry, agentId);
        },
        (error: unknown) => {
          if (signal.aborted) return;
          apply({ type: "error", ...target, message: errorMessage(error) });
        },
      );
      get.addFinalizer(() => {
        controller.abort();
        if (entry.channel === channel) entry.channel = null;
        entry.attaches -= 1;
        if (entry.attaches === 0 && live.get(entryKey) === entry) live.delete(entryKey);
      });
      return AsyncResult.success(state);
    }).pipe(Atom.withLabel(`paddock-terminal:attach:${key}`));
  });

  const command = <Input>(
    label: string,
    execute: (agentId: string, input: Input, registry: AtomRegistry.AtomRegistry) => Promise<void>,
  ): AtomCommand<Target<Input>, void, PaddockTerminalError> => ({
    label,
    run: (registry, { environmentId, input }) =>
      Effect.tryPromise({
        try: () => execute(environmentId, input, registry),
        catch: toTerminalError,
      }),
  });

  return {
    metadataFeed: (target: Target<null>) => metadataFeed(target.environmentId),
    metadata: (target: Target<null>) => metadataSummaries(target.environmentId),
    /** Polls the agent's terminal list often until the returned release; others are polled rarely. */
    focus,
    /** Opens the terminal when it is missing, then follows it: scrollback first, then live output. */
    attach: (target: Target<PaddockTerminalLaunch>) =>
      attachFamily(JSON.stringify([target.environmentId, target.input])),
    /** An attach that starts while this runs waits for it, so the launch's env and size win. */
    open: command<PaddockTerminalLaunch>(
      "paddock-terminal:open",
      async (agentId, launch, registry) => {
        const key = liveKey(agentId, paddockTerminalId(launch));
        const opened = openTerminal(agentId, launch);
        opening.set(key, opened);
        try {
          await opened;
        } finally {
          if (opening.get(key) === opened) opening.delete(key);
        }
        reload(registry, agentId);
      },
    ),
    /** Input waits for the attach's socket to open, and again while it reconnects. */
    write: command<PaddockTerminalWrite>("paddock-terminal:write", async (agentId, input) => {
      if (input.data.length === 0) return;
      const data = input.binary
        ? Uint8Array.from(input.data, (char) => char.charCodeAt(0))
        : input.data;
      const entry = liveTerminal(liveKey(agentId, paddockTerminalId(input)));
      if (entry.channel) entry.channel.write(data);
      else entry.pendingWrites.push(data);
    }),
    resize: command<PaddockTerminalResize>("paddock-terminal:resize", async (agentId, input) => {
      const entry = liveTerminal(liveKey(agentId, paddockTerminalId(input)));
      if (entry.channel) entry.channel.resize(input.cols, input.rows);
      else entry.pendingSize = { cols: input.cols, rows: input.rows };
    }),
    close: command<PaddockTerminalClose>(
      "paddock-terminal:close",
      async (agentId, input, registry) => {
        const id = paddockTerminalId(input);
        live.delete(liveKey(agentId, id));
        await client()
          .agent(agentId)
          .terminals.close(id)
          .catch((error: unknown) => {
            if (!isNotFound(error)) throw error;
          });
        reload(registry, agentId);
      },
    ),
  };
}
