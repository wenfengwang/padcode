import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as References from "effect/References";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import { Command, Flag, GlobalFlag } from "effect/cli";

import * as ServerConfig from "../config.ts";
import { ensureProviderInstance, paddockBootstrapConfig } from "../paddock/bootstrap.ts";
import {
  PadcodeSeedError,
  PadcodeSeedFile,
  runPadcodeSeed,
  SEED_FAILED,
  SEED_SKIPPED,
} from "../paddock/padcodeSeed.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerOwnership from "../serverOwnership.ts";
import { clearPersistedServerRuntimeState } from "../serverRuntimeState.ts";
import { resolveCliAuthConfig } from "./config.ts";

const decodeSeedFile = Schema.decodeEffect(Schema.fromJsonString(PadcodeSeedFile));

const runSeedCommand = Effect.fn("cli.padcodeSeed")(function* (flags: {
  readonly home: string;
  readonly file: string;
}) {
  const bootstrap = paddockBootstrapConfig();
  if (!bootstrap)
    return yield* new PadcodeSeedError({ detail: "PADDOCK_API_KEY is not set in the environment" });
  const fileSystem = yield* FileSystem.FileSystem;
  const text = yield* fileSystem
    .readFileString(flags.file)
    .pipe(
      Effect.mapError(
        (cause) => new PadcodeSeedError({ detail: `cannot read ${flags.file}`, cause }),
      ),
    );
  const file = yield* decodeSeedFile(text).pipe(
    Effect.mapError(
      (cause) => new PadcodeSeedError({ detail: `${flags.file} is not a hand-over file`, cause }),
    ),
  );
  const logLevel = yield* GlobalFlag.LogLevel;
  const config = yield* resolveCliAuthConfig({ baseDir: Option.some(flags.home) }, logLevel);
  const { layerPadcodeSeed, paddockSeedSource } = yield* Effect.promise(
    () => import("../paddock/padcodeSeedRuntime.ts"),
  );
  const seed = Effect.gen(function* () {
    yield* ensureProviderInstance(bootstrap);
    return yield* runPadcodeSeed({
      file,
      instanceId: bootstrap.instanceId,
      harness: bootstrap.harness,
      paddock: paddockSeedSource,
    });
  }).pipe(
    Effect.provide(
      layerPadcodeSeed.pipe(
        Layer.provide(ServerConfig.layer(config)),
        Layer.provide(Layer.succeed(References.MinimumLogLevel, config.logLevel)),
      ),
    ),
  );
  // Holding the ownership lock keeps a server from starting on this home midway.
  const report = yield* ServerOwnership.acquireServerOwnership(config.serverRuntimeStatePath).pipe(
    Effect.provide(ProcessRunner.layer),
    Effect.andThen(seed),
    Effect.tap(() => clearPersistedServerRuntimeState(config.serverRuntimeStatePath)),
    Effect.scoped,
    Effect.provide(ServerConfig.layer(config)),
  );
  for (const line of report.report) yield* Console.log(line);
  if (report.incomplete > 0)
    return yield* new PadcodeSeedError({
      detail: `INCOMPLETE: ${report.incomplete} project or thread entries were ${SEED_FAILED} or ${SEED_SKIPPED}`,
    });
});

// The report is the only output on stdout; logs and the final error go to stderr.
const layerStderrLogger = Logger.layer([Logger.withConsoleError(Logger.formatLogFmt)], {
  mergeWithExisting: false,
});

/** Exit code of a failure: the error's own (78 when a server owns the home), else 1. */
const exitCodeOf = (error: unknown) => {
  const code = (error as { [Runtime.errorExitCode]?: unknown } | null)?.[Runtime.errorExitCode];
  return typeof code === "number" ? code : 1;
};

/**
 * Hidden admin command for the 0.0 -> 0.1 migration: seeds a `sessmig seed` hand-over file into
 * a T3 home that no server runs on. Reads PADDOCK_API_KEY and PADDOCK_BASE_URL like the server.
 */
export const padcodeSeedCommand = Command.make("padcode-seed", {
  home: Flag.String("home").pipe(Flag.withDescription("The T3 home (T3CODE_HOME) to seed.")),
  file: Flag.String("file").pipe(Flag.withDescription("The hand-over JSON from sessmig seed.")),
}).pipe(
  Command.withDescription("Seed migrated Paddock conversations into a T3 home."),
  Command.unlisted,
  Command.withHandler((flags) =>
    // The failure is printed here, once, on stderr; the CLI runtime would log it on stdout.
    runSeedCommand(flags).pipe(
      Effect.catch((error) =>
        Console.error(error.message).pipe(
          Effect.andThen(
            Effect.sync(() => {
              process.exitCode = exitCodeOf(error);
            }),
          ),
        ),
      ),
      Effect.provide(layerStderrLogger),
    ),
  ),
);
