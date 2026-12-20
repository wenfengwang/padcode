import type { AgentScope } from "../agents/directory.ts";
import {
  PaddockError,
  type PaddockClient,
  type Terminal,
  type TerminalMessage,
} from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  createPaddockTerminalAtoms,
  paddockTerminalId,
  paddockTerminalSummary,
  threadTerminalOf,
} from "./paddockTerminal.ts";
import { createPaddockSandboxActivity, type PaddockSandboxActivity } from "./paddockSandbox.ts";
import { runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";
import { terminalOutputText } from "./terminalOutput.ts";

const agentId = EnvironmentId.make("agt_1");
const target = { threadId: "ses_1", terminalId: "term-1" };

function terminal(changes: Partial<Terminal> = {}): Terminal {
  return {
    id: paddockTerminalId(target),
    command: ["bash"],
    cwd: "/workspace",
    cols: 80,
    rows: 24,
    state: "running",
    exitCode: null,
    attached: false,
    createdAt: "2026-12-09T00:00:00.000Z",
    foreground: null,
    ...changes,
  };
}

function fakeClient(
  messages: ReadonlyArray<TerminalMessage>,
  options: { conflict?: boolean; openError?: unknown } = {},
) {
  const connections: Array<{ written: Array<Uint8Array | string>; closed: boolean }> = [];
  const opened: unknown[] = [];
  const closed: string[] = [];
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const client = {
    agent: (id: string) => {
      expect(id).toBe(agentId);
      return {
        terminals: {
          list: async () => [],
          open: async (terminalId: string, request: unknown) => {
            opened.push({ terminalId, request });
            if (options.openError !== undefined) throw options.openError;
            if (options.conflict) {
              throw new PaddockError({ status: 409, code: "conflict", message: "terminal_exists" });
            }
            return terminal();
          },
          get: async () => terminal(),
          close: async (terminalId: string) => {
            closed.push(terminalId);
          },
          attach: () => {
            const connection = { written: [] as Array<Uint8Array | string>, closed: false };
            connections.push(connection);
            return {
              write: (data: Uint8Array | string) => connection.written.push(data),
              resize: () => undefined,
              close: () => {
                connection.closed = true;
              },
              async *[Symbol.asyncIterator]() {
                await gate;
                yield* messages;
              },
            };
          },
        },
      };
    },
  } as unknown as PaddockClient;
  return { client, connections, opened, closed, release };
}

const output = (text: string): TerminalMessage => ({
  kind: "output",
  data: new TextEncoder().encode(text),
});

function until<A>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<A>,
  done: (value: A) => boolean,
): Promise<A> {
  return new Promise((resolve) => {
    let finished = false;
    const unsubscribe = registry.subscribe(
      atom,
      (value) => {
        if (finished || !done(value)) return;
        finished = true;
        queueMicrotask(() => unsubscribe());
        resolve(value);
      },
      { immediate: true },
    );
  });
}

describe("paddock terminal ids", () => {
  it("joins and splits the thread and terminal ids", () => {
    const id = paddockTerminalId(target);
    expect(id).toBe("ses_1--term-1");
    expect(threadTerminalOf(id)).toEqual(target);
    expect(threadTerminalOf("foreign")).toBeNull();
  });

  it("maps a terminal to a summary of its thread", () => {
    expect(paddockTerminalSummary(terminal({ foreground: { pid: 7, name: "vim" } }))).toMatchObject(
      {
        ...target,
        cwd: "/workspace",
        status: "running",
        hasRunningSubprocess: true,
        label: "vim",
      },
    );
    expect(paddockTerminalSummary(terminal({ id: "foreign" }))).toBeNull();
  });
});

describe("createPaddockTerminalAtoms", () => {
  it("detaches mounted and input-only connections without stopping anyone's terminal on removal", async () => {
    const fake = fakeClient([output("late")]);
    const registry = AtomRegistry.make();
    const controller = new AbortController();
    const scope = Atom.make<AgentScope | null>({
      userId: "one",
      environmentId: agentId,
      role: "member",
      signal: controller.signal,
      sessions: new Set([target.threadId]),
    });
    const atoms = createPaddockTerminalAtoms(
      () => fake.client,
      undefined,
      undefined,
      () => scope,
    );
    const attach = atoms.attach({ environmentId: agentId, input: target });
    registry.mount(attach);
    await until(
      registry,
      attach,
      (result) => AsyncResult.isSuccess(result) && result.value.status === "running",
    );
    await runAtomCommand(registry, atoms.write, {
      environmentId: agentId,
      input: { ...target, terminalId: "other", data: "ls" },
    });
    controller.abort();
    registry.set(scope, null);
    fake.release();
    expect(fake.connections.map((c) => c.closed)).toEqual([true, true]);
    expect(fake.closed).toEqual([]);
    const denied = await runAtomCommand(
      registry,
      atoms.write,
      { environmentId: agentId, input: { ...target, data: "no" } },
      { reportFailure: false },
    );
    expect(denied._tag).toBe("Failure");
    expect(AsyncResult.isSuccess(registry.get(attach))).toBe(false);
    expect(fake.connections).toHaveLength(2);
    registry.dispose();
  });

  it("opens, attaches, and reads the connection that took input written before the attach", async () => {
    const fake = fakeClient([output("$ "), { kind: "exit", exitCode: 0 }]);
    const atoms = createPaddockTerminalAtoms(() => fake.client);
    const registry = AtomRegistry.make();
    await runAtomCommand(registry, atoms.write, {
      environmentId: agentId,
      input: { ...target, data: "ls\n" },
    });
    const attach = atoms.attach({ environmentId: agentId, input: { ...target, cwd: null } });
    const unmount = registry.mount(attach);
    const running = await until(
      registry,
      attach,
      (result) => AsyncResult.isSuccess(result) && result.value.status === "running",
    );
    expect(AsyncResult.isSuccess(running)).toBe(true);
    expect(fake.opened).toEqual([{ terminalId: "ses_1--term-1", request: {} }]);
    expect(fake.connections).toEqual([{ written: ["ls\n"], closed: false }]);

    fake.release();
    const exited = AsyncResult.getOrThrow(
      await until(
        registry,
        attach,
        (result) => AsyncResult.isSuccess(result) && result.value.status === "exited",
      ),
    );
    expect(terminalOutputText(exited.output)).toBe("$ ");
    await vi.waitFor(() => expect(fake.connections).toEqual([{ written: ["ls\n"], closed: true }]));
    unmount();
  });

  it("takes an existing terminal on a conflict, resets on reconnect and ends closed", async () => {
    const fake = fakeClient(
      [
        output("old"),
        { kind: "connection", state: "reconnecting" },
        { kind: "connection", state: "open" },
        output("new"),
      ],
      { conflict: true },
    );
    const atoms = createPaddockTerminalAtoms(() => fake.client);
    const registry = AtomRegistry.make();
    const attach = atoms.attach({ environmentId: agentId, input: { ...target, cwd: "/w" } });
    const unmount = registry.mount(attach);
    fake.release();
    const closed = AsyncResult.getOrThrow(
      await until(
        registry,
        attach,
        (result) =>
          AsyncResult.isSuccess(result) &&
          result.value.version > 0 &&
          result.value.status === "closed",
      ),
    );
    expect(terminalOutputText(closed.output)).toBe("new");
    expect(closed.lifecycleVersion).toBe(1);
    unmount();
  });

  it("drops the connection holding input for a terminal it closes", async () => {
    const fake = fakeClient([output("$ ")]);
    const atoms = createPaddockTerminalAtoms(() => fake.client);
    const registry = AtomRegistry.make();
    await runAtomCommand(registry, atoms.write, {
      environmentId: agentId,
      input: { ...target, data: "exit\n" },
    });
    await runAtomCommand(registry, atoms.close, { environmentId: agentId, input: target });
    expect(fake.closed).toEqual(["ses_1--term-1"]);
    expect(fake.connections).toEqual([{ written: ["exit\n"], closed: true }]);

    const attach = atoms.attach({ environmentId: agentId, input: { ...target, cwd: null } });
    const unmount = registry.mount(attach);
    fake.release();
    await until(
      registry,
      attach,
      (result) =>
        AsyncResult.isSuccess(result) &&
        result.value.version > 0 &&
        result.value.status === "closed",
    );
    expect(fake.connections[1]).toEqual({ written: [], closed: false });
    unmount();
  });

  it("names a failed wake by the sandbox status it reports to the sandbox activity", async () => {
    const wake = new PaddockError({
      status: 503,
      code: "unavailable",
      reason: "wake_failed",
      message: "sandbox did not start",
      details: { retryAt: "2999-01-01T00:00:00.000Z" },
    });
    const fake = fakeClient([], { openError: wake });
    const reported: unknown[] = [];
    const sandbox = {
      userAction: () => undefined,
      reportFailure: (_environmentId: unknown, cause: unknown) => {
        reported.push(cause);
        return true;
      },
      status: () => ({
        state: "wakeFailed",
        failure: { reason: "wake_failed", message: "sandbox did not start", retryAt: null },
      }),
    } as unknown as PaddockSandboxActivity;
    const atoms = createPaddockTerminalAtoms(() => fake.client, sandbox);
    const result = await runAtomCommand(
      AtomRegistry.make(),
      atoms.open,
      { environmentId: agentId, input: { ...target, cwd: "/home/user/workspace/app" } },
      { reportFailure: false },
    );
    expect(fake.opened).toEqual([
      { terminalId: "ses_1--term-1", request: { cwd: "/home/user/workspace/app" } },
    ]);
    if (result._tag !== "Failure") throw new Error("the open succeeded");
    const message = (squashAtomCommandFailure(result) as Error).message;
    expect(message).toContain("Wake failed");
    expect(message).toContain("sandbox did not start");
    expect(reported).toEqual([wake]);
  });

  it("polls the terminal list only once the sandbox is known awake", async () => {
    let listed = 0;
    const client = {
      agent: () => ({
        terminals: {
          list: async () => {
            listed += 1;
            return [];
          },
        },
      }),
    } as unknown as PaddockClient;
    let awake: boolean | "error" = "error";
    const listeners = new Set<() => void>();
    const sandbox = {
      isAwake: async () => {
        if (awake === "error") throw new Error("state check failed");
        return awake;
      },
      onAwake: (_environmentId: unknown, listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as PaddockSandboxActivity;
    const atoms = createPaddockTerminalAtoms(() => client, sandbox);
    const registry = AtomRegistry.make();
    const unmount = registry.mount(atoms.metadata({ environmentId: agentId, input: null }));
    await vi.waitFor(() => expect(listeners.size).toBe(1));
    awake = false;
    for (const listener of listeners) listener();
    for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();
    expect(listed).toBe(0);
    awake = true;
    for (const listener of listeners) listener();
    await vi.waitFor(() => expect(listed).toBe(1));
    expect(listeners.size).toBe(0);
    unmount();
  });

  it("stops polling an agent Paddock answers is not found, and reads the agents again", async () => {
    vi.useFakeTimers({ now: 0 });
    try {
      let listed = 0;
      const client = {
        agent: () => ({
          terminals: {
            list: async () => {
              listed += 1;
              throw new PaddockError({ status: 404, code: "not_found", message: "no such agent" });
            },
          },
        }),
      } as unknown as PaddockClient;
      let reads = 0;
      const sandbox = createPaddockSandboxActivity({
        readAgents: async () => {
          reads += 1;
          return [];
        },
      });
      sandbox.observe(agentId, "awake");
      const atoms = createPaddockTerminalAtoms(() => client, sandbox);
      const registry = AtomRegistry.make();
      const unmount = registry.mount(atoms.metadata({ environmentId: agentId, input: null }));
      await vi.advanceTimersByTimeAsync(10);
      expect(listed).toBe(1);
      expect(sandbox.status(agentId)).toEqual({ state: "unknown" });
      expect(reads).toBe(1);
      await vi.advanceTimersByTimeAsync(10 * 60_000);
      expect(listed).toBe(1);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits for the sandbox to be seen awake after a list it refused as sleeping, and lets go on unmount", async () => {
    let listed = 0;
    let sleeping = true;
    const client = {
      agent: () => ({
        terminals: {
          list: async () => {
            listed += 1;
            if (sleeping) {
              throw new PaddockError({
                status: 503,
                code: "unavailable",
                reason: "sleeping",
                message: "the sandbox sleeps",
              });
            }
            return [];
          },
        },
      }),
    } as unknown as PaddockClient;
    const listeners = new Set<() => void>();
    const asleep: unknown[] = [];
    const sandbox = {
      isAwake: async () => true,
      observe: (environmentId: unknown, state: unknown) => asleep.push([environmentId, state]),
      onAwake: (_environmentId: unknown, listener: () => void) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    } as unknown as PaddockSandboxActivity;
    vi.useFakeTimers();
    try {
      const atoms = createPaddockTerminalAtoms(() => client, sandbox);
      const registry = AtomRegistry.make();
      const unmount = registry.mount(atoms.metadata({ environmentId: agentId, input: null }));
      await vi.advanceTimersByTimeAsync(10);
      expect(asleep).toEqual([[agentId, "sleeping"]]);
      await vi.advanceTimersByTimeAsync(120_000);
      expect(listed).toBe(1);
      expect(listeners.size).toBe(1);
      unmount();
      await vi.advanceTimersByTimeAsync(10);
      expect(listeners.size).toBe(0);

      const again = registry.mount(atoms.metadata({ environmentId: agentId, input: null }));
      await vi.advanceTimersByTimeAsync(10);
      expect(listeners.size).toBe(1);
      sleeping = false;
      for (const listener of listeners) listener();
      await vi.advanceTimersByTimeAsync(10);
      expect(listed).toBe(2);
      again();
    } finally {
      vi.useRealTimers();
    }
  });
});
