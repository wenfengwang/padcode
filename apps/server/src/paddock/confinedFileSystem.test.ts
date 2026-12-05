import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { confineLocalFileSystem, isExpectedProbe, localAccess } from "./confinedFileSystem.ts";

it("resolves paths before deciding, so `..` cannot step out", () => {
  const roots = { readWrite: ["/data/users/u1"], readOnly: ["/app"] };
  expect(localAccess(roots, "/data/users/u1/userdata/settings.json")).toBe("write");
  expect(localAccess(roots, "/data/users/u1/../u2/userdata")).toBe("none");
  expect(localAccess(roots, "/data/users/u10")).toBe("none");
  expect(localAccess(roots, "/app/dist/bin.mjs")).toBe("read");
  expect(localAccess(roots, "/etc/padcode/secrets/DATABASE_URL")).toBe("none");
});

it("allows only the listed /proc files, never another process's or its environment", () => {
  const roots = {
    readWrite: [],
    readOnly: [],
    readOnlyFiles: ["/proc/self/stat", "/proc/meminfo"],
  };
  expect(localAccess(roots, "/proc/self/stat")).toBe("read");
  expect(localAccess(roots, `/proc/${process.pid}/stat`)).toBe("read");
  expect(localAccess(roots, "/proc/meminfo")).toBe("read");
  for (const path of [
    "/proc/self/environ",
    "/proc/self/root/etc/passwd",
    "/proc/1/stat",
    "/proc",
  ]) {
    expect(localAccess(roots, path)).toBe("none");
  }
});

it.layer(NodeServices.layer)("confineLocalFileSystem", (it) => {
  it.effect("reads and writes the home, reads the app, and refuses everything else", () =>
    Effect.gen(function* () {
      const local = yield* FileSystem.FileSystem;
      const home = yield* local.makeTempDirectoryScoped({ prefix: "confined-home-" });
      const app = yield* local.makeTempDirectoryScoped({ prefix: "confined-app-" });
      const outside = yield* local.makeTempDirectoryScoped({ prefix: "confined-outside-" });
      yield* local.writeFileString(`${app}/bundle.mjs`, "app");
      yield* local.writeFileString(`${outside}/secret`, "secret");
      const fs = confineLocalFileSystem(local, { readWrite: [home], readOnly: [app] });

      yield* fs.writeFileString(`${home}/notes.txt`, "mine");
      expect(yield* fs.readFileString(`${home}/notes.txt`)).toBe("mine");
      expect(yield* fs.readFileString(`${app}/bundle.mjs`)).toBe("app");

      const refusals = [
        fs.readFileString(`${outside}/secret`),
        fs.readDirectory(outside),
        fs.writeFileString(`${app}/bundle.mjs`, "changed"),
        fs.writeFileString(`${outside}/new`, "x"),
        fs.copyFile(`${outside}/secret`, `${home}/stolen`),
        fs.symlink(`${outside}/secret`, `${home}/link`),
        fs.rename(`${home}/notes.txt`, `${outside}/moved`),
        // A file symlink inside the home, written through.
        local
          .symlink(`${home}/notes.txt`, `${home}/alias`)
          .pipe(Effect.andThen(fs.writeFileString(`${home}/alias`, "through"))),
        // A directory symlinked out of the home (made behind the confinement's back).
        local
          .symlink(outside, `${home}/escape`)
          .pipe(Effect.andThen(fs.readFileString(`${home}/escape/secret`))),
      ];
      for (const attempt of refusals) {
        const error = yield* Effect.flip(attempt);
        expect(String(error)).toContain("PermissionDenied");
      }
      expect(yield* local.readFileString(`${outside}/secret`)).toBe("secret");
      expect(yield* local.exists(`${home}/link`)).toBe(false);
    }),
  );
});

it("knows the server's own host probes, and nothing else, as expected refusals", () => {
  const roots = { readWrite: ["/data/users/u1"], readOnly: ["/app"] };
  const shell = `${(process.env.PATH ?? "/usr/bin").split(":")[0]}/sh`;
  for (const path of [
    shell,
    "/etc/machine-info",
    "/sys/class/dmi/id/sys_vendor",
    "/proc/42/cmdline",
  ]) {
    expect(isExpectedProbe(roots, path)).toBe(true);
  }
  for (const path of ["/etc/passwd", "/proc/42/environ", "/data/users/u2/userdata/settings.json"]) {
    expect(isExpectedProbe(roots, path)).toBe(false);
  }
});
