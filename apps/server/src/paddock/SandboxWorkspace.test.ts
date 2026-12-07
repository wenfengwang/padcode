import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import * as ServerConfig from "../config.ts";

import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  contentMatchFromRg,
  entriesFromFiles,
  layerEntries,
  layerFileSystem,
  rankEntries,
} from "./SandboxWorkspace.ts";
import { FakePaddock, finished, ROOT } from "./testing/FakePaddock.ts";

const REPO = `${ROOT}/home/user/workspace/repo`;

describe("SandboxWorkspace search", () => {
  it("lists files with their folders and ranks name matches first", () => {
    const entries = entriesFromFiles(["src/app/main.ts", "README.md", "src/main.css"]);
    expect(entries).toEqual([
      { path: "README.md", kind: "file" },
      { path: "src", kind: "directory" },
      { path: "src/app", kind: "directory" },
      { path: "src/app/main.ts", kind: "file" },
      { path: "src/main.css", kind: "file" },
    ]);
    const ranked = rankEntries(entries, "main", 2);
    expect(ranked.entries.map((entry) => entry.path).toSorted()).toEqual([
      "src/app/main.ts",
      "src/main.css",
    ]);
    expect(ranked.truncated).toBe(false);
    expect(rankEntries(entries, "", 2)).toEqual({ entries: entries.slice(0, 2), truncated: true });
  });

  it("reads rg's JSON matches with string offsets", () => {
    const line = JSON.stringify({
      type: "match",
      data: {
        path: { text: "./src/café.ts" },
        lines: { text: "const café = cafe;\r\n" },
        line_number: 7,
        submatches: [{ match: { text: "cafe" }, start: 14, end: 18 }],
      },
    });
    expect(contentMatchFromRg(line)).toEqual({
      path: "src/café.ts",
      lineNumber: 7,
      lineContent: "const café = cafe;",
      matchRanges: [{ start: 13, end: 17 }],
    });
    expect(contentMatchFromRg('{"type":"begin","data":{}}')).toBeUndefined();
  });
});

describe("SandboxWorkspace files", () => {
  const setup = (routerSecret?: string) => {
    const fake = new FakePaddock();
    const refreshed: Array<string> = [];
    const layer = layerFileSystem.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            WorkspaceFileSystem.WorkspaceFileSystem,
            WorkspaceFileSystem.WorkspaceFileSystem.of({
              getMetadata: () => Effect.succeed({ entries: [{ kind: "file", byteLength: 1 }] }),
              readFile: () => Effect.die("local read"),
              writeFile: () => Effect.die("local write"),
            }),
          ),
          Layer.succeed(
            KnownWorkspaces.KnownWorkspaces,
            KnownWorkspaces.KnownWorkspaces.of({
              contains: () => Effect.succeed(true),
              assertContains: () => Effect.void,
            }),
          ),
          Layer.succeed(
            WorkspaceEntries.WorkspaceEntries,
            WorkspaceEntries.WorkspaceEntries.of({
              browse: () => Effect.die("unused"),
              list: () => Effect.die("unused"),
              search: () => Effect.die("unused"),
              listIgnoredFiles: () => Effect.die("unused"),
              searchContents: () => Effect.die("unused"),
              refresh: (cwd) => Effect.sync(() => void refreshed.push(cwd)),
            }),
          ),
          WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer)),
          // The wrappers read only `routerSecret` from the config.
          Layer.succeed(ServerConfig.ServerConfig, {
            routerSecret: routerSecret === undefined ? undefined : Redacted.make(routerSecret),
          } as unknown as ServerConfig.ServerConfig["Service"]),
        ),
      ),
    );
    return { fake, refreshed, layer };
  };

  const withFake = <A, E, R>(fake: FakePaddock, effect: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.sync(() => fake.install()),
      () => effect,
      (uninstall) => Effect.sync(uninstall),
    );

  it.live("reads and writes project files in the sandbox with T3's checks", () => {
    const { fake, refreshed, layer } = setup();
    fake.addFile("/home/user/workspace/repo/a.txt", "﻿hello");
    fake.addFile("/home/user/workspace/repo/bin.dat", new Uint8Array([1, 0, 2]));
    fake.addFile("/home/user/notes.md", "outside");
    fake.addFile("/home/user/workspace/repo/empty.txt", "");
    return withFake(
      fake,
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const read = yield* files.readFile({ cwd: REPO, relativePath: "a.txt" });
        expect(read).toEqual({
          relativePath: "a.txt",
          contents: "hello",
          byteLength: 8,
          truncated: false,
        });
        expect((yield* files.readFile({ cwd: REPO, relativePath: "empty.txt" })).contents).toBe("");
        // An agent names files by their sandbox path; outside the project they are read-only.
        expect(
          yield* files.readFile({ cwd: REPO, relativePath: "/home/user/notes.md" }),
        ).toMatchObject({
          contents: "outside",
          readOnly: true,
        });
        expect(
          yield* files.readFile({ cwd: REPO, relativePath: "gone.txt", allowMissing: true }),
        ).toMatchObject({ exists: false });
        expect(
          (yield* Effect.flip(files.readFile({ cwd: REPO, relativePath: "bin.dat" })))._tag,
        ).toBe("WorkspaceBinaryFileError");
        expect((yield* Effect.flip(files.readFile({ cwd: REPO, relativePath: "../x" })))._tag).toBe(
          "WorkspacePathOutsideRootError",
        );

        yield* files.writeFile({ cwd: REPO, relativePath: "a.txt", contents: "bye" });
        expect(
          new TextDecoder("utf-8", { ignoreBOM: true }).decode(
            fake.files.get("/home/user/workspace/repo/a.txt")?.data,
          ),
        ).toBe("﻿bye");
        expect(refreshed).toEqual([]);
        yield* files.writeFile({ cwd: REPO, relativePath: "src/new.ts", contents: "x" });
        expect(refreshed).toEqual([REPO]);
        expect(
          (yield* Effect.flip(
            files.writeFile({ cwd: REPO, relativePath: ".git/config", contents: "" }),
          ))._tag,
        ).toBe("WorkspaceFilePathEscapeError");
      }).pipe(Effect.provide(layer)),
    );
  });

  it.live("answers metadata of sandbox paths with one stat per agent", () => {
    const { fake, layer } = setup();
    fake.onExec = () => finished("41ed|4096\n81a4|12\n-\n");
    return withFake(
      fake,
      Effect.gen(function* () {
        const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
        const result = yield* files.getMetadata({
          paths: [`${REPO}/src`, "/srv/local.txt", `${REPO}/a.txt`, `${REPO}/gone`],
        });
        expect(result.entries).toEqual([
          { kind: "directory" },
          { kind: "file", byteLength: 1 },
          { kind: "file", byteLength: 12 },
          null,
        ]);
        expect(fake.execs).toHaveLength(1);
      }).pipe(Effect.provide(layer)),
    );
  });

  it.live("keeps a relative browse from a sandbox project inside its sandbox", () => {
    const { fake, layer } = setup();
    fake.addFile("/home/user/workspace/repo/a.txt", "a");
    const entries = layerEntries.pipe(
      Layer.provide(layer),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            WorkspaceEntries.WorkspaceEntries,
            WorkspaceEntries.WorkspaceEntries.of({
              browse: () => Effect.die("local browse"),
              list: () => Effect.die("local list"),
              search: () => Effect.die("local search"),
              listIgnoredFiles: () => Effect.die("local list"),
              searchContents: () => Effect.die("local search"),
              refresh: () => Effect.die("local refresh"),
            }),
          ),
          WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer)),
          Layer.succeed(ServerConfig.ServerConfig, {
            routerSecret: undefined,
          } as unknown as ServerConfig.ServerConfig["Service"]),
        ),
      ),
    );
    return withFake(
      fake,
      Effect.gen(function* () {
        const listing = yield* WorkspaceEntries.WorkspaceEntries;
        for (const partialPath of ["../../../../../", "../../../../../../.."]) {
          const result = yield* listing.browse({ cwd: REPO, partialPath });
          expect(result.parentPath).toBe(ROOT);
          expect(result.entries.map((entry) => entry.fullPath)).toEqual([`${ROOT}/home`]);
        }
        expect((yield* listing.browse({ partialPath: ROOT })).parentPath).toBe(ROOT);
        const up = yield* listing.browse({ cwd: REPO, partialPath: "../" });
        expect(up.parentPath).toBe(`${ROOT}/home/user/workspace`);
      }).pipe(Effect.provide(entries)),
    );
  });

  it.effect("refuses every local path under the Padcode router", () => {
    const { layer } = setup("padcode-router-secret-that-is-long-enough");
    const entries = layerEntries.pipe(
      Layer.provide(layer),
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(
            WorkspaceEntries.WorkspaceEntries,
            WorkspaceEntries.WorkspaceEntries.of({
              browse: () => Effect.die("local browse"),
              list: () => Effect.die("local list"),
              search: () => Effect.die("local search"),
              listIgnoredFiles: () => Effect.die("local list"),
              searchContents: () => Effect.die("local search"),
              refresh: () => Effect.die("local refresh"),
            }),
          ),
          WorkspacePaths.layer.pipe(Layer.provide(NodeServices.layer)),
          Layer.succeed(ServerConfig.ServerConfig, {
            routerSecret: Redacted.make("padcode-router-secret-that-is-long-enough"),
          } as unknown as ServerConfig.ServerConfig["Service"]),
        ),
      ),
    );
    return Effect.gen(function* () {
      const files = yield* WorkspaceFileSystem.WorkspaceFileSystem;
      const local = ["/etc/passwd", "/proc/self/environ", "~/x", "/data/users/user_other/userdata"];
      for (const path of local) {
        const read = yield* Effect.flip(files.readFile({ cwd: "/", relativePath: path }));
        expect(read._tag).toBe("WorkspacePathOutsideRootError");
      }
      // `~/` from a sandbox project is the pod's home, not the sandbox's.
      const home = yield* Effect.flip(files.readFile({ cwd: REPO, relativePath: "~/x" }));
      expect(home._tag).toBe("WorkspacePathOutsideRootError");
      const write = yield* Effect.flip(
        files.writeFile({ cwd: "/tmp", relativePath: "x", contents: "x" }),
      );
      expect(write._tag).toBe("WorkspacePathOutsideRootError");
      expect((yield* files.getMetadata({ paths: local })).entries).toEqual([
        null,
        null,
        null,
        null,
      ]);

      const listing = yield* WorkspaceEntries.WorkspaceEntries;
      const browse = yield* Effect.flip(listing.browse({ partialPath: "/data/users/" }));
      expect(browse._tag).toBe("WorkspaceEntriesReadDirectoryError");
      const search = yield* Effect.flip(listing.search({ cwd: "/etc", query: "passwd", limit: 5 }));
      expect(search._tag).toBe("WorkspaceRootNotExistsError");
    }).pipe(Effect.provide(Layer.mergeAll(layer, entries)));
  });
});
