import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as LaunchBrowser from "./launchBrowser.ts";

interface MockSpawnResult {
  readonly spawnError?: PlatformError.PlatformError;
  readonly stdout?: string;
}

const makeMockHandle = (input: MockSpawnResult = {}) =>
  ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(1),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
    exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
    isRunning: Effect.succeed(true),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout:
      input.stdout === undefined
        ? Stream.empty
        : Stream.make(new TextEncoder().encode(input.stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });

const layerTest = (input: {
  readonly platform: NodeJS.Platform;
  readonly env?: Record<string, string>;
  readonly onSpawn?: (command: ChildProcess.StandardCommand) => void;
  readonly spawnResult?: (command: ChildProcess.StandardCommand) => MockSpawnResult | undefined;
}) =>
  Layer.mergeAll(
    LaunchBrowser.layer.pipe(
      Layer.provide(
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) =>
            Effect.gen(function* () {
              if (!ChildProcess.isStandardCommand(command)) {
                throw new Error("Expected a standard command");
              }
              input.onSpawn?.(command);
              const result = input.spawnResult?.(command);
              if (result?.spawnError) return yield* result.spawnError;
              return makeMockHandle(result);
            }),
          ),
        ),
      ),
    ),
    Layer.succeed(HostProcess.Platform, input.platform),
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: input.env ?? {} })),
  );

const launch = (target: string) =>
  LaunchBrowser.BrowserLauncher.use((launcher) => launcher.launchBrowser(target));

it.effect.each([
  { lookup: "SYSTEMROOT", env: { SYSTEMROOT: "D:\\Windows", windir: "E:\\Windows" }, drive: "D" },
  { lookup: "PATH", env: {}, drive: "C" },
])("opens the WSL browser via $lookup with the requested URL", ({ lookup, env, drive }) =>
  Effect.gen(function* () {
    const defaultPowerShell = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
    const mountedPowerShell =
      "/custom-mount/d/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";
    const executable = lookup === "PATH" ? "powershell.exe" : mountedPowerShell;
    const missing = PlatformError.systemError({
      _tag: "NotFound",
      module: "ChildProcess",
      method: "spawn",
    });
    const target = "http://localhost:3773";
    const spawned: ChildProcess.StandardCommand[] = [];
    yield* launch(target).pipe(
      Effect.provide(
        layerTest({
          platform: "linux",
          env: { ...env, WSL_DISTRO_NAME: "Ubuntu" },
          onSpawn: (command) => spawned.push(command),
          spawnResult: (command) => {
            if (command.command === defaultPowerShell) return { spawnError: missing };
            if (command.command !== "wslpath") return undefined;
            return lookup === "PATH"
              ? { spawnError: missing }
              : { stdout: `${mountedPowerShell}\n` };
          },
        }),
      ),
      Effect.provideService(HostProcess.Environment, {}),
    );
    assert.deepEqual(
      spawned.map((command) => command.command),
      [defaultPowerShell, "wslpath", executable],
    );
    assert.deepEqual(spawned[1]?.args, [
      "-u",
      `${drive}:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
    ]);
    const encoded = String(spawned[2]?.args.at(-1));
    assert.include(Buffer.from(encoded, "base64").toString("utf16le"), `Start '${target}'`);
  }),
);

it.effect("reports a browser that cannot spawn because PATH ends in a file as a launch error", () =>
  Effect.gen(function* () {
    const error = yield* launch("http://localhost:3773").pipe(
      Effect.provide(
        layerTest({
          platform: "linux",
          onSpawn: () => {
            throw Object.assign(new Error("spawn ENOTDIR"), { code: "ENOTDIR", syscall: "spawn" });
          },
        }),
      ),
      Effect.provideService(HostProcess.Environment, {}),
      Effect.flip,
    );
    assert.equal(error._tag, "BrowserLaunchError");
  }),
);

it.effect("launched browsers do not inherit ELECTRON_RUN_AS_NODE", () =>
  Effect.gen(function* () {
    const spawned: ChildProcess.StandardCommand[] = [];
    yield* launch("https://example.com").pipe(
      Effect.provide(layerTest({ platform: "linux", onSpawn: (command) => spawned.push(command) })),
      Effect.provideService(HostProcess.Environment, { PATH: "/bin", ELECTRON_RUN_AS_NODE: "1" }),
    );
    assert.deepEqual(
      spawned.map((command) => ({
        command: command.command,
        env: command.options.env,
        extendEnv: command.options.extendEnv,
      })),
      [{ command: "xdg-open", env: { PATH: "/bin" }, extendEnv: false }],
    );
  }).pipe(Effect.provide(NodeServices.layer)),
);
