import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { localAccess } from "./confinedFileSystem.ts";
import { makeRoutingFileSystem, parseStat, routerLocalRoots } from "./RoutingFileSystem.ts";
import { FakePaddock, FakePaddockError, finished, ROOT } from "./testing/FakePaddock.ts";

const setup = () => {
  const fake = new FakePaddock();
  const localCalls: Array<string> = [];
  const fs = makeRoutingFileSystem(
    FileSystem.makeNoop({
      readFile: (path) => Effect.sync(() => (localCalls.push(path), new Uint8Array([1]))),
    }),
  );
  return { fake, fs, localCalls };
};

const withFake = <A, E, R>(fake: FakePaddock, effect: Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => fake.install()),
    () => effect,
    (uninstall) => Effect.sync(uninstall),
  );

describe("RoutingFileSystem", () => {
  it("parses stat's record", () => {
    const info = parseStat("41ed|4096|1796405998.5|1796405990|0|21|65024|2|1000|1000|8|4096\n");
    expect(info.type).toBe("Directory");
    expect(Option.getOrThrow(info.mtime).getTime()).toBe(1796405998500);
    expect(Option.isNone(info.birthtime)).toBe(true);
    expect(info.size).toBe(4096n);
    expect(parseStat("81a4|5|1|1|1|1|1|1|1|1|1|1").type).toBe("File");
  });

  it.live("serves sandbox paths from Paddock and other paths locally", () => {
    const { fake, fs, localCalls } = setup();
    fake.addFile("/w/repo/a.txt", "hello");
    fake.addFile("/w/repo/src/b.ts", "b");
    fake.onExec = ({ request }) =>
      request.command?.[0] === "realpath"
        ? finished("/w/repo\n")
        : request.command?.[0] === "stat"
          ? finished("", 1, "stat: cannot statx '/w/nope': No such file or directory\n")
          : finished("");
    return withFake(
      fake,
      Effect.gen(function* () {
        expect(new TextDecoder().decode(yield* fs.readFile(`${ROOT}/w/repo/a.txt`))).toBe("hello");
        yield* fs.writeFileString(`${ROOT}/w/repo/new/c.txt`, "c");
        expect(fake.files.has("/w/repo/new/c.txt")).toBe(true);
        expect((yield* fs.readDirectory(`${ROOT}/w/repo`)).toSorted()).toEqual([
          "a.txt",
          "new",
          "src",
        ]);
        expect(yield* fs.readDirectory(`${ROOT}/w/repo`, { recursive: true })).toContain(
          "src/b.ts",
        );
        expect(yield* fs.realPath(`${ROOT}/w/./repo`)).toBe(`${ROOT}/w/repo`);
        const missing = yield* Effect.flip(fs.stat(`${ROOT}/w/nope`));
        expect(missing.reason._tag).toBe("NotFound");
        yield* fs.remove(`${ROOT}/w/gone`, { force: true });
        const notFound = yield* Effect.flip(fs.readFile(`${ROOT}/w/gone`));
        expect(notFound.reason._tag).toBe("NotFound");
        yield* fs.readFile("/srv/local.txt");
        expect(localCalls).toEqual(["/srv/local.txt"]);
        expect(fake.execs.map((call) => call.request.command?.[0])).toEqual(["realpath", "stat"]);
      }),
    );
  });

  it.live("watches like Node: direct children by name, a moved file as remove and create", () => {
    const { fake, fs } = setup();
    fake.addFile("/w/repo/.git/HEAD", "ref: refs/heads/main\n");
    fake.addFile("/w/repo/.git/index", "");
    return withFake(
      fake,
      Effect.gen(function* () {
        let ready = 0;
        const events = yield* fs
          .watch(`${ROOT}/w/repo/.git`, { onReady: () => void (ready += 1) })
          .pipe(Stream.take(5), Stream.runCollect, Effect.forkChild);
        const upstream = yield* Effect.promise(() => fake.watch(0));
        upstream.stream.push({ type: "resync" });
        // A second watch below the first shares its Paddock watch, ready at once.
        const nestedReady = Deferred.makeUnsafe<void>();
        const nested = yield* fs
          .watch(`${ROOT}/w/repo/.git/refs`, {
            onReady: () => Deferred.doneUnsafe(nestedReady, Effect.void),
          })
          .pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
        yield* Deferred.await(nestedReady);
        expect(fake.watches.map((watch) => watch.path)).toEqual(["/w/repo/.git"]);
        upstream.stream.push({
          type: "change",
          path: "/w/repo/.git/objects/ab/cd",
          kind: "created",
          to: null,
        });
        upstream.stream.push({
          type: "change",
          path: "/w/repo/.git/index",
          kind: "modified",
          to: null,
        });
        upstream.stream.push({
          type: "change",
          path: "/w/repo/.git/HEAD.lock",
          kind: "moved",
          to: "/w/repo/.git/HEAD",
        });
        upstream.stream.push({
          type: "change",
          path: "/w/repo/.git/refs/heads",
          kind: "created",
          to: null,
        });
        // A gap: every child counts as updated.
        upstream.stream.push({ type: "resync" });
        const collected = yield* Fiber.join(events);
        expect(ready).toBe(1);
        expect(collected).toEqual([
          { _tag: "Update", path: "index" },
          { _tag: "Remove", path: "HEAD.lock" },
          { _tag: "Create", path: "HEAD" },
          { _tag: "Update", path: "HEAD" },
          { _tag: "Update", path: "index" },
        ]);
        expect(yield* Fiber.join(nested)).toEqual([{ _tag: "Create", path: "heads" }]);
      }),
    );
  });

  it.live("watches a file through its directory", () => {
    const { fake, fs } = setup();
    return withFake(
      fake,
      Effect.gen(function* () {
        const events = yield* fs
          .watch(`${ROOT}/w/trace.json`)
          .pipe(Stream.take(1), Stream.runCollect, Effect.forkChild);
        const first = yield* Effect.promise(() => fake.watch(0));
        first.stream.fail(new FakePaddockError(409, "conflict", "not a directory"));
        const parent = yield* Effect.promise(() => fake.watch(1));
        expect(parent.path).toBe("/w");
        parent.stream.push({ type: "resync" });
        parent.stream.push({ type: "change", path: "/w/other", kind: "modified", to: null });
        parent.stream.push({ type: "change", path: "/w/trace.json", kind: "modified", to: null });
        expect(yield* Fiber.join(events)).toEqual([{ _tag: "Update", path: "trace.json" }]);
      }),
    );
  });
});

describe("routerLocalRoots", () => {
  const roots = routerLocalRoots("/data/users/u1");

  it("lets the server read the host pressure and its own cgroup's usage", () => {
    for (const path of [
      "/proc/pressure/cpu",
      "/proc/pressure/memory",
      "/proc/pressure/io",
      "/proc/self/cgroup",
      "/sys/fs/cgroup/cpu.max",
      "/sys/fs/cgroup/memory.current",
    ]) {
      expect(localAccess(roots, path), path).toBe("read");
    }
  });

  it("still refuses other processes, the environment and other cgroups", () => {
    for (const path of [
      "/proc/self/environ",
      "/proc/1/cgroup",
      "/sys/fs/cgroup/kubepods/memory.current",
      "/sys/fs/cgroup/cgroup.procs",
      "/data/users/u2/userdata",
    ]) {
      expect(localAccess(roots, path), path).toBe("none");
    }
  });
});
