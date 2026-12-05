/**
 * `ChildProcessSpawner` routing (plan §3.2): a command with a sandbox cwd or path argument runs via
 * Paddock's streamed exec, everything else locally. Exec takes stdin as one string, so the command
 * starts once stdin ends (or at once when nothing writes it): no interactive stdin.
 */
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import type * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as ServerConfig from "../config.ts";
import {
  acquireExecSlot,
  findSandboxAgent,
  paddockApi,
  parseSandboxPath,
  remoteEnv,
  toPlatformError,
  toSandboxText,
  toSandboxVirtualPath,
  type ExecFrame,
  type ExecRequest,
} from "./sandboxRemote.ts";

const EXEC_TIMEOUT_SECONDS = 3600;

const SIGNAL_NUMBERS: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGKILL: 9,
  SIGTERM: 15,
};

const wordText = (word: string | Redacted.Redacted<string>) =>
  Redacted.isRedacted(word) ? Redacted.value(word) : word;

/** The sandbox agent a command runs in, or undefined for a local command. */
function sandboxAgentOf(command: ChildProcess.Command): string | undefined {
  if (command._tag === "PipedCommand") {
    return sandboxAgentOf(command.left) ?? sandboxAgentOf(command.right);
  }
  const cwd = command.options.cwd;
  const fromCwd = cwd === undefined ? undefined : parseSandboxPath(cwd)?.agentId;
  return fromCwd ?? findSandboxAgent([command.command, ...command.args.map(wordText)]);
}

/** Local tools the server looks for on its own at start. */
const PROBED_COMMANDS: ReadonlySet<string> = new Set(["tailscale", "gh", "hostnamectl", "sh"]);

const basename = (command: string) => command.slice(command.lastIndexOf("/") + 1);

/** Git's subcommand words: `git -C x -c k=v worktree list` is `["worktree", "list"]`. */
function gitSubcommand(argv: ReadonlyArray<string>): ReadonlyArray<string> {
  const words: Array<string> = [];
  for (let index = 1; index < argv.length && words.length < 2; index += 1) {
    const arg = argv[index] ?? "";
    if (
      words.length === 0 &&
      ["-C", "-c", "--git-dir", "--work-tree", "--namespace"].includes(arg)
    ) {
      index += 1;
      continue;
    }
    if (arg.startsWith("-")) continue;
    words.push(arg);
  }
  return words;
}

/**
 * Rewrites the sandbox paths that `git rev-parse` (one path per line) and `git worktree list`
 * (`worktree <path>` records, or lines that start with a path) print into T3 paths.
 */
function gitOutputRewrite(
  argv: ReadonlyArray<string>,
  agentId: string,
): ((stdout: string) => string) | undefined {
  if (basename(argv[0] ?? "") !== "git") return undefined;
  const [sub, next] = gitSubcommand(argv);
  if (sub === "rev-parse") {
    return (stdout) =>
      stdout.replace(/^\/[^\n]*$/gm, (line) => toSandboxVirtualPath(agentId, line));
  }
  if (sub === "worktree" && next === "list") {
    const prefix = toSandboxVirtualPath(agentId, "/");
    return (stdout) =>
      stdout
        .split(/(\0|\n)/)
        .map((field) =>
          field.startsWith("worktree /")
            ? `worktree ${prefix}${field.slice("worktree ".length)}`
            : field.startsWith("/")
              ? `${prefix}${field}`
              : field,
        )
        .join("");
  }
  return undefined;
}

let nextPid = 2_000_000_000;

type Output = Queue.Queue<Uint8Array, PlatformError.PlatformError | Cause.Done>;

const spawnError = (command: string, description: string, cause?: unknown) =>
  PlatformError.systemError({
    _tag: "Unknown",
    module: "ChildProcess",
    method: "spawn",
    pathOrDescriptor: command,
    description,
    cause,
  });

/** Builds the exec request of a routed command; fails when it cannot run in one sandbox. */
function remoteRequest(
  command: ChildProcess.StandardCommand,
  agentId: string,
): { readonly request: ExecRequest; readonly argv: ReadonlyArray<string> } {
  const { shell, cwd, env } = command.options;
  const translate = (text: string) => toSandboxText(text, agentId);
  const argv = shell
    ? [typeof shell === "string" ? shell : "/bin/sh", "-c", translate(command.command)]
    : [translate(command.command), ...command.args.map((arg) => translate(wordText(arg)))];
  const location = cwd === undefined ? undefined : parseSandboxPath(cwd);
  const requestEnv = remoteEnv(env, agentId);
  return {
    argv,
    request: {
      command: argv,
      ...(location ? { cwd: location.path } : {}),
      ...(Object.keys(requestEnv).length > 0 ? { env: requestEnv } : {}),
      timeoutSeconds: EXEC_TIMEOUT_SECONDS,
    },
  };
}

const spawnRemote = Effect.fnUntraced(function* (
  agentId: string,
  command: ChildProcess.StandardCommand,
) {
  const built = yield* Effect.try({
    try: () => remoteRequest(command, agentId),
    catch: (cause) =>
      spawnError(command.command, cause instanceof Error ? cause.message : String(cause), cause),
  });
  const rewrite = gitOutputRewrite(built.argv, agentId);
  const stdoutQueue: Output = yield* Queue.unbounded<
    Uint8Array,
    PlatformError.PlatformError | Cause.Done
  >();
  const stderrQueue: Output = yield* Queue.unbounded<
    Uint8Array,
    PlatformError.PlatformError | Cause.Done
  >();
  const allQueue: Output = yield* Queue.unbounded<
    Uint8Array,
    PlatformError.PlatformError | Cause.Done
  >();
  const exit = Deferred.makeUnsafe<ChildProcessSpawner.ExitStatus, PlatformError.PlatformError>();
  const encoder = new TextEncoder();

  const stdinChunks: Array<Uint8Array> = [];
  let stdinWriting = false;
  let releaseStdin: () => void = () => {};
  const stdinClosed = new Promise<void>((resolve) => (releaseStdin = resolve));
  let started = false;
  let finished = false;
  let killSignal: ChildProcess.Signal = "SIGTERM";
  let killed = false;
  let close: (() => void) | undefined;

  const finish = (status: ChildProcessSpawner.ExitStatus) => {
    if (finished) return;
    finished = true;
    for (const queue of [stdoutQueue, stderrQueue, allQueue]) Queue.endUnsafe(queue);
    Deferred.doneUnsafe(exit, Exit.succeed(status));
  };
  const fail = (error: PlatformError.PlatformError) => {
    if (finished) return;
    finished = true;
    for (const queue of [stdoutQueue, stderrQueue, allQueue]) {
      Queue.failCauseUnsafe(queue, Cause.fail(error));
    }
    Deferred.doneUnsafe(exit, Exit.fail(error));
  };
  const emit = (queue: Output, bytes: Uint8Array) => {
    Queue.offerUnsafe(queue, bytes);
    Queue.offerUnsafe(allQueue, bytes);
  };

  let stdinDone = false;
  const run = async () => {
    // One macrotask lets a stdin writer forked beside the output reader begin first.
    if (!stdinDone) await new Promise<void>((resolve) => setImmediate(resolve));
    if (stdinWriting) await stdinClosed;
    if (finished) return;
    const stdin =
      stdinChunks.length === 0 ? undefined : Buffer.concat(stdinChunks).toString("utf8");
    const release = await acquireExecSlot(agentId);
    let stdout = "";
    let exitFrame: Extract<ExecFrame, { type: "exit" }> | undefined;
    try {
      if (killed) {
        finish({ _tag: "Signaled", signal: killSignal });
        return;
      }
      const stream = paddockApi().sandbox.execStream(agentId, {
        ...built.request,
        ...(stdin === undefined ? {} : { stdin }),
      });
      close = () => stream.close();
      // A kill can land while the request is being made.
      if (killed) stream.close();
      for await (const frame of stream) {
        if (frame.type === "stdout") {
          if (rewrite) stdout += frame.data;
          else emit(stdoutQueue, encoder.encode(frame.data));
        } else if (frame.type === "stderr") {
          emit(stderrQueue, encoder.encode(frame.data));
        } else {
          exitFrame = frame;
        }
      }
    } catch (cause) {
      fail(toPlatformError("ChildProcess", "spawn", command.command)(cause));
      return;
    } finally {
      release();
    }
    if (rewrite && stdout.length > 0) emit(stdoutQueue, encoder.encode(rewrite(stdout)));
    if (exitFrame === undefined) {
      // Closed before its exit: killed by us.
      finish({ _tag: "Signaled", signal: killSignal });
    } else if (exitFrame.exitCode === null) {
      finish({ _tag: "Signaled", signal: (exitFrame.signal ?? "SIGKILL") as ChildProcess.Signal });
    } else {
      finish({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(exitFrame.exitCode) });
    }
  };

  const startNow = () => {
    if (started) return;
    started = true;
    void run().catch((cause: unknown) =>
      fail(toPlatformError("ChildProcess", "spawn", command.command)(cause)),
    );
  };
  // Output or exit was asked for: start, after a stdin writer forked beside the reader has begun.
  const ensureStarted = Effect.suspend(() =>
    started
      ? Effect.void
      : Effect.yieldNow.pipe(
          Effect.andThen(Effect.yieldNow),
          Effect.andThen(Effect.sync(startNow)),
        ),
  );

  const closeStdin = () => {
    stdinDone = true;
    releaseStdin();
    startNow();
  };

  // stdin given as a stream in the command's options is collected the same way.
  const stdinOption = command.options.stdin;
  const stdinStream =
    stdinOption !== undefined &&
    typeof stdinOption === "object" &&
    !Stream.isStream(stdinOption) &&
    "stream" in stdinOption
      ? stdinOption.stream
      : stdinOption;
  if (Stream.isStream(stdinStream)) {
    stdinWriting = true;
    yield* Stream.runForEach(
      stdinStream as Stream.Stream<Uint8Array, PlatformError.PlatformError>,
      (chunk) => Effect.sync(() => void stdinChunks.push(chunk)),
    ).pipe(Effect.ensuring(Effect.sync(closeStdin)), Effect.ignore, Effect.forkScoped);
  }

  const kill = (options?: ChildProcess.KillOptions) =>
    Effect.sync(() => {
      if (finished) return;
      killSignal = options?.killSignal ?? "SIGTERM";
      if (!started) {
        started = true;
        finish({ _tag: "Signaled", signal: killSignal });
        return;
      }
      killed = true;
      close?.();
    });

  yield* Effect.addFinalizer(() => kill());

  const exitStatus = Effect.andThen(ensureStarted, Deferred.await(exit));
  const output = (queue: Output) =>
    Stream.unwrap(Effect.as(ensureStarted, Stream.fromQueue(queue)));

  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(nextPid++),
    exitStatus,
    exitCode: Effect.map(exitStatus, (status) =>
      status._tag === "Exited"
        ? status.code
        : ChildProcessSpawner.ExitCode(128 + (SIGNAL_NUMBERS[status.signal] ?? 15)),
    ),
    isRunning: Effect.sync(() => !finished),
    kill,
    stdin: Sink.suspend(() => {
      stdinWriting = true;
      return Sink.forEach((chunk: Uint8Array) => Effect.sync(() => void stdinChunks.push(chunk)));
    }).pipe(Sink.ensuring(Effect.sync(closeStdin))),
    stdout: output(stdoutQueue),
    stderr: output(stderrQueue),
    all: output(allQueue),
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
    unref: Effect.succeed(Effect.void),
  });
});

const make = Effect.gen(function* () {
  const local = yield* ChildProcessSpawner.ChildProcessSpawner;
  // Under the Padcode router, commands run only in Paddock sandboxes (see routerMode.ts).
  const localAllowed = (yield* ServerConfig.ServerConfig).routerSecret === undefined;
  return ChildProcessSpawner.make((command) => {
    const agentId = sandboxAgentOf(command);
    if (agentId === undefined) {
      if (localAllowed) return local.spawn(command);
      // The server probes for local tools at start (tailscale, gh, hostnamectl, a shell): those
      // refusals are expected; any other command (git falling back to local, say) warns.
      const name = command._tag === "PipedCommand" ? "(piped)" : basename(command.command);
      const log = PROBED_COMMANDS.has(name) ? Effect.logDebug : Effect.logWarning;
      return log("Refused a local command under the Padcode router", {
        command: name,
      }).pipe(
        Effect.andThen(
          // NotFound: callers already treat a command that is not installed as absent.
          Effect.fail(
            PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
              description: "Commands run only in a Paddock sandbox here.",
            }),
          ),
        ),
      );
    }
    if (command._tag === "PipedCommand") {
      return Effect.fail(
        PlatformError.badArgument({
          module: "ChildProcess",
          method: "spawn",
          description: "A piped command cannot run in a Paddock sandbox.",
        }),
      );
    }
    return spawnRemote(agentId, command);
  });
});

/** Replaces the provided spawner with one that runs sandbox commands through Paddock. */
export const layer = Layer.effect(ChildProcessSpawner.ChildProcessSpawner, make);
