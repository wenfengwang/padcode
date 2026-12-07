import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as Redacted from "effect/Redacted";

import * as ServerConfig from "../config.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as RoutingSpawner from "./RoutingSpawner.ts";
import { remoteEnv, toSandboxText } from "./sandboxRemote.ts";
import { AGENT, FakePaddock, finished, ROOT } from "./testing/FakePaddock.ts";

const REPO = `${ROOT}/home/user/workspace/repo`;

/** The routing spawner over a local spawner that records what reaches it. */
const setup = (routerSecret?: string) => {
  const fake = new FakePaddock();
  const local: Array<string> = [];
  const localSpawner = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.sync(() =>
        local.push(command._tag === "StandardCommand" ? command.command : "piped"),
      ).pipe(Effect.andThen(Effect.die("local spawn"))),
    ),
  );
  // The spawner reads only `routerSecret` from the config.
  const config = Layer.succeed(ServerConfig.ServerConfig, {
    routerSecret: routerSecret === undefined ? undefined : Redacted.make(routerSecret),
  } as unknown as ServerConfig.ServerConfig["Service"]);
  const layer = ProcessRunner.layer.pipe(
    Layer.provideMerge(RoutingSpawner.layer),
    Layer.provide(localSpawner),
    Layer.provide(config),
  );
  return { fake, local, layer };
};

const withFake = <A, E, R>(fake: FakePaddock, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => fake.install()),
    () => effect,
    (uninstall) => Effect.sync(uninstall),
  );

describe("sandbox paths", () => {
  it("translates sandbox paths inside arguments and refuses another agent's", () => {
    expect(toSandboxText(`--git-dir=${REPO}/.git`, AGENT)).toBe(
      "--git-dir=/home/user/workspace/repo/.git",
    );
    expect(toSandboxText(ROOT, AGENT)).toBe("/");
    expect(toSandboxText("relative/path", AGENT)).toBe("relative/path");
    expect(() => toSandboxText("/sandboxes/agt_00000000000000000000000000/x", AGENT)).toThrow();
  });

  it("sends only the variables a caller set, never the server's own", () => {
    expect(
      remoteEnv(
        {
          PATH: "/custom/bin",
          HOME: "/root",
          INHERITED: "same",
          GIT_INDEX_FILE: `${REPO}/.git/index.copy`,
          LANGUAGE: "C",
          GIT_ASKPASS: "/srv/askpass.sh",
          GITHUB_TOKEN: "ghp_server_token",
          GH_TOKEN: "ghp_server_token",
          UNSET: undefined,
        },
        AGENT,
        { INHERITED: "same", LANGUAGE: "en" },
      ),
    ).toEqual({ GIT_INDEX_FILE: "/home/user/workspace/repo/.git/index.copy", LANGUAGE: "C" });
  });

  it("sends a Git trace file only when it is in the command's sandbox", () => {
    const trace = (path: string) => remoteEnv({ GIT_TRACE2_EVENT: path }, AGENT, {});
    expect(trace(`${ROOT}/tmp/t3code-git-trace2-x/trace.json`)).toEqual({
      GIT_TRACE2_EVENT: "/tmp/t3code-git-trace2-x/trace.json",
    });
    expect(trace("/tmp/t3code-git-trace2-1-x.json")).toEqual({});
    expect(trace("/sandboxes/agt_00000000000000000000000000/tmp/trace.json")).toEqual({});
  });

  it("refuses a scratch index or object store outside the command's sandbox", () => {
    const scratch = (key: string, path: string) => remoteEnv({ [key]: path }, AGENT, {});
    expect(scratch("GIT_INDEX_FILE", `${ROOT}/tmp/t3code-commit-index-x/index`)).toEqual({
      GIT_INDEX_FILE: "/tmp/t3code-commit-index-x/index",
    });
    expect(scratch("GIT_OBJECT_DIRECTORY", `${ROOT}/tmp/t3code-commit-index-x/objects`)).toEqual({
      GIT_OBJECT_DIRECTORY: "/tmp/t3code-commit-index-x/objects",
    });
    for (const key of ["GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY"]) {
      expect(() => scratch(key, "/tmp/t3code-commit-index-x/index")).toThrow(key);
      expect(() => scratch(key, "/sandboxes/agt_00000000000000000000000000/tmp/index")).toThrow(
        key,
      );
    }
  });
});

describe("RoutingSpawner", () => {
  it.live("runs a sandbox command through exec with its stdin, args and env translated", () => {
    const { fake, local, layer } = setup();
    fake.onExec = () => finished("4b825dc\n", 0, "warning: x\n");
    return withFake(
      fake,
      Effect.gen(function* () {
        const runner = yield* ProcessRunner.ProcessRunner;
        const result = yield* runner.run({
          command: "git",
          args: ["-C", REPO, "hash-object", "--stdin"],
          cwd: REPO,
          stdin: "hello\n",
          env: { ...process.env, T3_ROUTING_TEST: `${REPO}/x` },
        });
        expect(result.stdout).toBe("4b825dc\n");
        expect(result.stderr).toBe("warning: x\n");
        expect(result.code).toBe(0);
        expect(local).toEqual([]);
        expect(fake.execs.map((call) => [call.agentId, call.request])).toEqual([
          [
            AGENT,
            {
              command: ["git", "-C", "/home/user/workspace/repo", "hash-object", "--stdin"],
              cwd: "/home/user/workspace/repo",
              env: { T3_ROUTING_TEST: "/home/user/workspace/repo/x" },
              stdin: "hello\n",
              timeoutSeconds: 3600,
            },
          ],
        ]);
      }).pipe(Effect.provide(layer)),
    );
  });

  it.live("returns the paths git prints as T3 paths", () => {
    const { fake, layer } = setup();
    fake.onExec = ({ request }) =>
      request.command?.includes("rev-parse")
        ? finished("/home/user/workspace/repo\n.git\n")
        : finished(
            "worktree /home/user/workspace/repo\0HEAD abc\0\0worktree /home/user/workspace/.worktrees/a\0HEAD def\0\0",
          );
    return withFake(
      fake,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        expect(
          yield* spawner.string(
            ChildProcess.make("git", ["rev-parse", "--show-toplevel", "--git-dir"], { cwd: REPO }),
          ),
        ).toBe(`${REPO}\n.git\n`);
        expect(
          yield* spawner.string(
            ChildProcess.make("git", ["-C", REPO, "worktree", "list", "--porcelain", "-z"]),
          ),
        ).toBe(
          `worktree ${REPO}\0HEAD abc\0\0worktree ${ROOT}/home/user/workspace/.worktrees/a\0HEAD def\0\0`,
        );
        expect(fake.execs[1]?.request.cwd).toBeUndefined();
      }).pipe(Effect.provide(layer)),
    );
  });

  it.live("kills by closing the stream, and reports a signal end as 128 + its number", () => {
    const { fake, layer } = setup();
    const opened = Deferred.makeUnsafe<void>();
    fake.onExec = ({ request }) => {
      if (request.command?.[0] === "timeout") return finished("", null);
      Deferred.doneUnsafe(opened, Effect.void);
      return undefined;
    };
    return withFake(
      fake,
      Effect.gen(function* () {
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const status = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(ChildProcess.make("sleep", ["60"], { cwd: REPO }));
            yield* Effect.forkScoped(handle.exitCode);
            yield* Deferred.await(opened);
            yield* handle.kill();
            return yield* handle.exitStatus;
          }),
        );
        expect(status).toEqual({ _tag: "Signaled", signal: "SIGTERM" });
        expect(fake.execs[0]?.stream.closed).toBe(true);
        expect(yield* spawner.exitCode(ChildProcess.make("timeout", [], { cwd: REPO }))).toBe(137);
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect("leaves every other command to the local spawner", () => {
    const { local, layer } = setup();
    return Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const exit = yield* Effect.exit(
        Effect.scoped(spawner.spawn(ChildProcess.make("git", ["status"], { cwd: "/srv/repo" }))),
      );
      expect(exit._tag).toBe("Failure");
      expect(local).toEqual(["git"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses local commands under the Padcode router", () => {
    const { local, layer } = setup("padcode-router-secret-that-is-long-enough");
    return Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const exit = yield* Effect.exit(
        Effect.scoped(spawner.spawn(ChildProcess.make("git", ["status"], { cwd: "/srv/repo" }))),
      );
      expect(exit._tag).toBe("Failure");
      expect(local).toEqual([]);
    }).pipe(Effect.provide(layer));
  });
});
