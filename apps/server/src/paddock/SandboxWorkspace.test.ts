import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as KnownWorkspaces from "../workspace/KnownWorkspaces.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspaceFileSystem from "../workspace/WorkspaceFileSystem.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import {
  contentMatchFromRg,
  entriesFromFiles,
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
  const setup = () => {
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
});
