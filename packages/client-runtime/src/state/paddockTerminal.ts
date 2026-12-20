// @effect-diagnostics globalDate:off - A failed wake is named outside an Effect runtime.
import {
  PaddockError,
  type PaddockClient,
  type Terminal,
  type TerminalConnection,
} from "@paddockai/client";
import type {
  EnvironmentId,
  TerminalAttachStreamEvent,
  TerminalSessionSnapshot,
  TerminalSummary,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import { mFallback, type M } from "gt-i18n";

import { type AgentScopeAtom, scopedResult } from "../agents/directory.ts";
import { agentSandboxLabel } from "../agents/sandboxStatus.ts";
import {
  type PaddockSandboxActivity,
  sandboxWakeFailure,
  whenSandboxAwake,
} from "./paddockSandbox.ts";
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

function plainMessage(error: unknown): string {
  return error instanceof Error && error.message.length > 0 ? error.message : String(error);
}

function isConflict(error: unknown): boolean {
  return PaddockError.is(error) && error.status === 409;
}

function isNotFound(error: unknown): boolean {
  return PaddockError.is(error) && error.status === 404;
}

/**
 * One terminal's SDK connections: those its attaches read, the latest taking input, and one a
 * write or resize made before any attach, which the next attach reads.
 */
interface LiveTerminal {
  readonly attached: Array<TerminalConnection>;
  unattached: TerminalConnection | null;
}

function isSleeping(cause: unknown): boolean {
  return PaddockError.is(cause) && cause.status === 503 && cause.reason === "sleeping";
}

/**
 * Terminals of an agent's sandbox on Paddock (`agt.terminals.*`), keyed for the UI by
 * (thread, terminal) like the T3 terminal atoms: the agent is the environment and the
 * Paddock terminal id joins the thread id and the terminal id.
 */
export function createPaddockTerminalAtoms(
  client: () => PaddockClient,
  sandbox?: PaddockSandboxActivity,
  resolve: M = mFallback,
  access?: AgentScopeAtom,
) {
  // A failed wake reads as the agent's sandbox status, which the tracker keeps.
  const errorMessage = (agentId: string, error: unknown): string =>
    sandbox !== undefined && sandboxWakeFailure(error) !== null
      ? agentSandboxLabel(sandbox.status(agentId as EnvironmentId), resolve).text
      : plainMessage(error);
  const toTerminalError =
    (agentId: string) =>
    (error: unknown): PaddockTerminalError =>
      new PaddockTerminalError({
        status: PaddockError.is(error) ? error.status : 0,
        message: errorMessage(agentId, error),
      });
  const live = new Map<string, LiveTerminal>();
  const opening = new Map<string, Promise<unknown>>();
  const liveKey = (agentId: string, id: string) => `${agentId}\n${id}`;
  const liveTerminal = (key: string): LiveTerminal => {
    let entry = live.get(key);
    if (!entry) {
      entry = { attached: [], unattached: null };
      live.set(key, entry);
    }
    return entry;
  };
  const inputConnection = (agentId: string, id: string): TerminalConnection => {
    const entry = liveTerminal(liveKey(agentId, id));
    const latest = entry.attached.at(-1);
    if (latest) return latest;
    entry.unattached ??= client().agent(agentId).terminals.attach(id);
    return entry.unattached;
  };

  const focused = new Map<string, number>();
  const listed = new Set<string>();
  const refused = new Set<string>();
  const watchedScopes = new WeakSet<AbortSignal>();
  const canUse = (registry: AtomRegistry.AtomRegistry, id: EnvironmentId) => {
    if (access === undefined) return true;
    const scope = registry.get(access(id));
    if (scope === null || scope.signal.aborted) return false;
    if (!watchedScopes.has(scope.signal)) {
      watchedScopes.add(scope.signal);
      scope.signal.addEventListener(
        "abort",
        () => {
          const prefix = liveKey(id, "");
          for (const [key, entry] of live) {
            if (!key.startsWith(prefix)) continue;
            for (const connection of entry.attached) connection.close();
            entry.unattached?.close();
            live.delete(key);
          }
          for (const key of opening.keys()) if (key.startsWith(prefix)) opening.delete(key);
          listed.delete(id);
          refused.delete(id);
        },
        { once: true },
      );
    }
    return true;
  };
  const sandboxGate = (agentId: string) => {
    if (sandbox === undefined || listed.has(agentId)) return Effect.void;
    return whenSandboxAwake(sandbox, agentId as EnvironmentId, {
      seenAsleep: refused.has(agentId),
    });
  };
  const listFailed = (agentId: string, cause: unknown, at: number) => {
    listed.delete(agentId);
    if (sandbox === undefined) return;
    if (isSleeping(cause)) {
      refused.add(agentId);
      sandbox.observe(agentId as EnvironmentId, "sleeping", at);
    } else if (isNotFound(cause)) sandbox.reportGone(agentId as EnvironmentId, at);
    else sandbox.reportFailure(agentId as EnvironmentId, cause, at);
  };
  const pollDelay = (agentId: string) =>
    Effect.sync(() => (focused.has(agentId) ? METADATA_POLL : UNFOCUSED_METADATA_POLL));

  // Paddock has no change feed for terminals, so the list is polled while someone reads it:
  // often for an agent on screen (focus), rarely for the others.
  const metadataFeed = Atom.family((agentId: string) =>
    scopedResult(
      (get) => (access === undefined ? agentId : get(access(agentId as EnvironmentId))?.signal),
      (refresh, scope) =>
        Atom.make((get) => {
          get(refresh);
          return Stream.fromEffectSchedule(
            Effect.suspend(() => sandboxGate(agentId)).pipe(
              Effect.andThen(Clock.currentTimeMillis),
              Effect.flatMap((at) =>
                Effect.tryPromise({
                  try: async (signal) => {
                    try {
                      const terminals = await client().agent(agentId).terminals.list({ signal });
                      if (signal.aborted || (typeof scope !== "string" && scope.aborted)) return [];
                      listed.add(agentId);
                      refused.delete(agentId);
                      // Paddock lists terminals only from an awake sandbox.
                      sandbox?.observe(agentId as EnvironmentId, "awake", at);
                      return terminals;
                    } catch (cause) {
                      if (!signal.aborted) listFailed(agentId, cause, at);
                      throw cause;
                    }
                  },
                  catch: toTerminalError(agentId),
                }),
              ),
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
          ).pipe(Stream.filter((feed): feed is PaddockTerminalMetadataFeed => feed !== null));
        }),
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

  const openTerminal = (agentId: string, launch: PaddockTerminalLaunch) => {
    sandbox?.userAction(agentId as EnvironmentId);
    const at = Date.now();
    return openOrGetTerminal(agentId, launch).then(
      (terminal) => {
        refused.delete(agentId);
        sandbox?.observe(agentId as EnvironmentId, "awake", at);
        return terminal;
      },
      (error: unknown) => {
        sandbox?.reportFailure(agentId as EnvironmentId, error, at);
        throw error;
      },
    );
  };
  const openOrGetTerminal = async (agentId: string, launch: PaddockTerminalLaunch) => {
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
      if (access && get(access(agentId as EnvironmentId)) === null) return AsyncResult.initial();
      if (!canUse(get.registry, agentId as EnvironmentId)) return AsyncResult.initial();
      const controller = new AbortController();
      const signal = controller.signal;
      const id = paddockTerminalId(target);
      const entryKey = liveKey(agentId, id);
      const entry = liveTerminal(entryKey);
      const connection = entry.unattached ?? client().agent(agentId).terminals.attach(id);
      entry.unattached = null;
      entry.attached.push(connection);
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
        let decoder = new TextDecoder();
        for await (const message of connection) {
          if (message.kind === "output") {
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
          }
        }
        apply({ type: "closed", ...target });
      };
      const detach = () => {
        connection.close();
        const at = entry.attached.indexOf(connection);
        if (at >= 0) entry.attached.splice(at, 1);
      };
      void run().then(
        () => {
          detach();
          if (!signal.aborted) reload(get.registry, agentId);
        },
        (error: unknown) => {
          detach();
          if (signal.aborted) return;
          apply({ type: "error", ...target, message: errorMessage(agentId, error) });
        },
      );
      get.addFinalizer(() => {
        controller.abort();
        detach();
        if (
          entry.attached.length === 0 &&
          entry.unattached === null &&
          live.get(entryKey) === entry
        )
          live.delete(entryKey);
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
        try: () => {
          if (!canUse(registry, environmentId)) throw new Error("This agent is not available.");
          return execute(environmentId, input, registry);
        },
        catch: toTerminalError(environmentId),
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
    /** Input before the terminal's connection first opens is sent at that open (SDK); input while it reconnects is dropped. */
    write: command<PaddockTerminalWrite>("paddock-terminal:write", async (agentId, input) => {
      if (input.data.length === 0) return;
      const data = input.binary
        ? Uint8Array.from(input.data, (char) => char.charCodeAt(0))
        : input.data;
      inputConnection(agentId, paddockTerminalId(input)).write(data);
    }),
    resize: command<PaddockTerminalResize>("paddock-terminal:resize", async (agentId, input) => {
      inputConnection(agentId, paddockTerminalId(input)).resize(input.cols, input.rows);
    }),
    close: command<PaddockTerminalClose>(
      "paddock-terminal:close",
      async (agentId, input, registry) => {
        const id = paddockTerminalId(input);
        const key = liveKey(agentId, id);
        live.get(key)?.unattached?.close();
        live.delete(key);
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
