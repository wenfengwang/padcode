import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { toHostDrivePath } from "../workspace/hostDrivePath.ts";

export class BrowserLaunchError extends Schema.TaggedError<BrowserLaunchError>()(
  "BrowserLaunchError",
  {
    target: Schema.String,
    command: Schema.String,
    args: Schema.Array(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to launch browser target '${this.target}' with '${[this.command, ...this.args].join(" ")}'`;
  }
}

interface ProcessLaunch {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly options: ChildProcess.CommandOptions;
}

const POWERSHELL_ARGUMENTS_PREFIX = [
  "-NoProfile",
  "-NonInteractive",
  "-ExecutionPolicy",
  "Bypass",
  "-EncodedCommand",
] as const;

const WSL_POWERSHELL_COMMAND = "powershell.exe";

const DETACHED_IGNORE_STDIO_OPTIONS = {
  detached: true,
  stdin: "ignore",
  stdout: "ignore",
  stderr: "ignore",
} as const satisfies ChildProcess.CommandOptions;

const BrowserLaunchEnvConfig = Config.all({
  SYSTEMROOT: Config.String("SYSTEMROOT").pipe(Config.option),
  windir: Config.String("windir").pipe(Config.option),
  WSL_DISTRO_NAME: Config.String("WSL_DISTRO_NAME").pipe(Config.option),
  WSL_INTEROP: Config.String("WSL_INTEROP").pipe(Config.option),
  SSH_CONNECTION: Config.String("SSH_CONNECTION").pipe(Config.option),
  SSH_TTY: Config.String("SSH_TTY").pipe(Config.option),
  container: Config.String("container").pipe(Config.option),
}).pipe(
  Config.map((input): NodeJS.ProcessEnv =>
    Object.fromEntries(
      Object.entries(input).flatMap(([key, value]) =>
        Option.match(value, {
          onNone: () => [],
          onSome: (resolved) => [[key, resolved]],
        }),
      ),
    ),
  ),
);

const readBrowserLaunchEnv = BrowserLaunchEnvConfig.pipe(Effect.orElseSucceed(() => ({})));

function encodeUtf16LeBase64(input: string): string {
  const bytes = new Uint8Array(input.length * 2);
  for (let index = 0; index < input.length; index += 1) {
    const code = input.charCodeAt(index);
    bytes[index * 2] = code & 0xff;
    bytes[index * 2 + 1] = code >>> 8;
  }
  return Base64.encode(bytes);
}

function escapePowerShellStringLiteral(input: string): string {
  return `'${input.replace(/['\u2018-\u201b]/g, "$&$&")}'`;
}

function resolvePowerShellPath(env: NodeJS.ProcessEnv): string {
  const windowsRoot = env.SYSTEMROOT || env.windir || String.raw`C:\Windows`;
  return `${windowsRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

const WSL_DEFAULT_POWERSHELL_PATH = "/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe";

function shouldUseWindowsHostFromWsl(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): boolean {
  return (
    platform === "linux" &&
    (env.WSL_DISTRO_NAME !== undefined || env.WSL_INTEROP !== undefined) &&
    env.SSH_CONNECTION === undefined &&
    env.SSH_TTY === undefined &&
    env.container === undefined
  );
}

function windowsBrowserLaunch(target: string, command: string, detached: boolean): ProcessLaunch {
  const encodedCommand = encodeUtf16LeBase64(
    `$ProgressPreference = 'SilentlyContinue'; Start ${escapePowerShellStringLiteral(target)}`,
  );
  return {
    command,
    args: [...POWERSHELL_ARGUMENTS_PREFIX, encodedCommand],
    options: {
      detached,
      shell: false,
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    },
  };
}

function buildBrowserLaunch(
  target: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): ProcessLaunch {
  if (platform === "darwin") {
    return { command: "open", args: [target], options: DETACHED_IGNORE_STDIO_OPTIONS };
  }
  if (platform === "win32") {
    return windowsBrowserLaunch(target, resolvePowerShellPath(env), false);
  }
  if (shouldUseWindowsHostFromWsl(platform, env)) {
    return windowsBrowserLaunch(target, WSL_DEFAULT_POWERSHELL_PATH, true);
  }
  return { command: "xdg-open", args: [target], options: DETACHED_IGNORE_STDIO_OPTIONS };
}

const spawnDetached = Effect.fn("launchBrowser.spawn")(function* (
  target: string,
  launch: ProcessLaunch,
): Effect.fn.Return<void, BrowserLaunchError, ChildProcessSpawner.ChildProcessSpawner> {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const { ELECTRON_RUN_AS_NODE: _runAsNode, ...env } = yield* HostProcess.Environment;
  const onError = (cause: unknown) =>
    new BrowserLaunchError({ target, command: launch.command, args: launch.args, cause });
  yield* spawner
    .spawn(
      ChildProcess.make(launch.command, launch.args, {
        ...launch.options,
        env,
        extendEnv: false,
      }),
    )
    .pipe(
      Effect.flatMap((handle) => handle.unref),
      Effect.asVoid,
      Effect.scoped,
      Effect.mapError(onError),
      Effect.catchDefect((cause) => Effect.fail(onError(cause))),
    );
});

const isSpawnNotFound = (error: BrowserLaunchError) =>
  PlatformError.isPlatformError(error.cause) &&
  error.cause.reason._tag === "NotFound" &&
  error.cause.reason.method === "spawn";

const launchBrowser = Effect.fn("launchBrowser")(function* (
  target: string,
): Effect.fn.Return<void, BrowserLaunchError, ChildProcessSpawner.ChildProcessSpawner> {
  const platform = yield* HostProcess.Platform;
  const env = yield* readBrowserLaunchEnv;
  const launch = buildBrowserLaunch(target, platform, env);
  const spawnWith = (command: string) => spawnDetached(target, { ...launch, command });
  const firstAttempt = yield* spawnWith(launch.command).pipe(Effect.result);
  if (firstAttempt._tag === "Success") return;
  if (launch.command !== WSL_DEFAULT_POWERSHELL_PATH || !isSpawnNotFound(firstAttempt.failure)) {
    return yield* firstAttempt.failure;
  }
  const mounted = yield* toHostDrivePath(resolvePowerShellPath(env));
  if (mounted.startsWith("/") && mounted !== launch.command) {
    const mountedAttempt = yield* spawnWith(mounted).pipe(Effect.result);
    if (mountedAttempt._tag === "Success") return;
    if (!isSpawnNotFound(mountedAttempt.failure)) return yield* mountedAttempt.failure;
  }
  return yield* spawnWith(WSL_POWERSHELL_COMMAND);
});

export class BrowserLauncher extends Context.Service<
  BrowserLauncher,
  {
    readonly launchBrowser: (target: string) => Effect.Effect<void, BrowserLaunchError>;
  }
>()("t3/process/launchBrowser/BrowserLauncher") {}

export const layer = Layer.effect(
  BrowserLauncher,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return BrowserLauncher.of({
      launchBrowser: Effect.fnUntraced(
        function* (target) {
          return yield* launchBrowser(target);
        },
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      ),
    });
  }),
);
