import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as PtyAdapter from "@t3tools/shared/PtyAdapter";

import * as ServerConfig from "../config.ts";
import * as PaddockPtyAdapter from "./PaddockPtyAdapter.ts";
import { FakePaddock, FakePaddockError, ROOT } from "./testing/FakePaddock.ts";

const setup = (routerSecret?: string) => {
  const fake = new FakePaddock();
  const local: Array<string> = [];
  const layer = PaddockPtyAdapter.layer.pipe(
    Layer.provide(
      Layer.succeed(
        PtyAdapter.PtyAdapter,
        PtyAdapter.PtyAdapter.of({
          spawn: (input) =>
            Effect.sync(() => void local.push(input.cwd)).pipe(
              Effect.andThen(Effect.fail(new PtyAdapter.PtySpawnError({ adapter: "local" }))),
            ),
        }),
      ),
    ),
    // The adapter reads only `routerSecret` from the config.
    Layer.provide(
      Layer.succeed(ServerConfig.ServerConfig, {
        routerSecret: routerSecret === undefined ? undefined : Redacted.make(routerSecret),
      } as unknown as ServerConfig.ServerConfig["Service"]),
    ),
  );
  return { fake, local, layer };
};

const withFake = <A, E, R>(fake: FakePaddock, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => fake.install()),
    () => effect,
    (uninstall) => Effect.sync(uninstall),
  );

const spawnInput = (cwd: string, cols = 80): PtyAdapter.PtySpawnInput => ({
  shell: "bash",
  args: ["-l"],
  cwd,
  cols,
  rows: 24,
  env: { ...process.env, TERM_PROGRAM: "t3code", T3_TERMINAL_TEST: "1" },
  terminalKey: "thread-1:default",
});

const encode = (text: string) => new TextEncoder().encode(text);

describe("PaddockPtyAdapter", () => {
  it.live("opens a sandbox PTY for the terminal and carries its input, output and exit", () => {
    const { fake, local, layer } = setup();
    return withFake(
      fake,
      Effect.gen(function* () {
        const adapter = yield* PtyAdapter.PtyAdapter;
        const pty = yield* adapter.spawn(spawnInput(`${ROOT}/home/user/workspace/repo`));
        const ptyId = PaddockPtyAdapter.ptyIdFor("thread-1:default");
        expect(ptyId).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
        expect(fake.ptyCalls).toEqual([`open ${ptyId}`, `attach ${ptyId}`]);
        expect(fake.ptys.get(ptyId)?.request).toEqual({
          command: ["bash", "-l"],
          cwd: "/home/user/workspace/repo",
          cols: 80,
          rows: 24,
          env: { TERM_PROGRAM: "t3code", T3_TERMINAL_TEST: "1", TERM: "xterm-256color" },
        });
        const connection = fake.connections[0];
        if (!connection) throw new Error("not attached");
        // Scrollback that arrives before T3 subscribes is kept for it; a split UTF-8 character too.
        connection.frames.push({ type: "output", data: encode("$ echo hé").subarray(0, 9) });
        const output: Array<string> = [];
        const exited = yield* Effect.callback<PtyAdapter.PtyExitEvent>((resume) => {
          pty.onData((data) => output.push(data));
          pty.onExit((event) => resume(Effect.succeed(event)));
          pty.write("ls\r");
          pty.resize(120, 40);
          connection.frames.push({ type: "output", data: encode("é").subarray(1) });
          connection.frames.push({ type: "exit", exitCode: 3 });
        });
        expect(output.join("")).toBe("$ echo hé");
        expect(exited).toEqual({ exitCode: 3, signal: null });
        expect(connection.written).toEqual(["ls\r"]);
        expect(connection.resized).toEqual([[120, 40]]);
        expect(local).toEqual([]);
      }).pipe(Effect.provide(layer)),
    );
  });

  it.live("attaches to the terminal's PTY that is still running, and kill closes it", () => {
    const { fake, layer } = setup();
    const ptyId = PaddockPtyAdapter.ptyIdFor("thread-1:default");
    fake.ptys.set(ptyId, {
      request: { command: ["bash", "-l"], cols: 100, rows: 30 },
      state: "running",
      exitCode: null,
    });
    return withFake(
      fake,
      Effect.gen(function* () {
        const adapter = yield* PtyAdapter.PtyAdapter;
        const pty = yield* adapter.spawn(spawnInput(`${ROOT}/home/user/workspace/repo`));
        expect(fake.ptyCalls).toEqual([`open ${ptyId}`, `get ${ptyId}`, `attach ${ptyId}`]);
        expect(fake.connections[0]?.resized).toEqual([[80, 24]]);
        const exited = yield* Effect.callback<PtyAdapter.PtyExitEvent>((resume) => {
          pty.onExit((event) => resume(Effect.succeed(event)));
          pty.kill();
        });
        expect(exited.exitCode).toBe(0);
        expect(fake.ptyCalls.at(-1)).toBe(`close ${ptyId}`);
      }).pipe(Effect.provide(layer)),
    );
  });

  it.live("reads the foreground command from the PTY, and none while the sandbox sleeps", () => {
    const { fake, layer } = setup();
    const ptyId = PaddockPtyAdapter.ptyIdFor("thread-1:default");
    return withFake(
      fake,
      Effect.gen(function* () {
        const adapter = yield* PtyAdapter.PtyAdapter;
        const pty = yield* adapter.spawn(spawnInput(`${ROOT}/home/user/workspace/repo`));
        const foreground = () =>
          Effect.tryPromise({
            try: () => pty.foreground!(),
            catch: (cause) => cause as FakePaddockError,
          });
        expect(yield* foreground()).toBeNull();
        fake.ptys.get(ptyId)!.foreground = { pid: 4242, name: "sleep" };
        expect(yield* foreground()).toBe("sleep");
        fake.ptyGetError = new FakePaddockError(503, "unavailable", "the sandbox is not awake");
        expect(yield* foreground()).toBeNull();
        fake.ptyGetError = new FakePaddockError(500, "internal", "boom");
        expect((yield* Effect.flip(foreground())).status).toBe(500);
        expect(fake.ptyCalls.filter((call) => call.startsWith("get"))).toHaveLength(4);
        expect(fake.ptyCalls.filter((call) => call.startsWith("open"))).toHaveLength(1);
      }).pipe(Effect.provide(layer)),
    );
  });

  it.effect("leaves local terminals to the local adapter", () => {
    const { local, layer } = setup();
    return Effect.gen(function* () {
      const adapter = yield* PtyAdapter.PtyAdapter;
      yield* Effect.flip(adapter.spawn(spawnInput("/srv/repo")));
      expect(local).toEqual(["/srv/repo"]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("refuses local terminals under the Padcode router", () => {
    const { local, layer } = setup("padcode-router-secret-that-is-long-enough");
    return Effect.gen(function* () {
      const adapter = yield* PtyAdapter.PtyAdapter;
      const error = yield* Effect.flip(adapter.spawn(spawnInput("/srv/repo")));
      expect(error.adapter).toBe("paddock");
      expect(local).toEqual([]);
    }).pipe(Effect.provide(layer));
  });
});
