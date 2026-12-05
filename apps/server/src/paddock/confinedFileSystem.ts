// @effect-diagnostics nodeBuiltinImport:off -- path resolution (realpath) for the confinement check.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * The local file system of a T3 server the Padcode router runs (see routerMode.ts): several users'
 * servers share a pod, so a user's server may write only under its own home (T3CODE_HOME, which
 * holds its TMPDIR) and read only that and the app's own files. Sandbox paths never get here.
 */
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";

export interface LocalRoots {
  readonly readWrite: ReadonlyArray<string>;
  readonly readOnly: ReadonlyArray<string>;
  /** Single files that may be read, such as a few `/proc` entries. */
  readonly readOnlyFiles?: ReadonlyArray<string>;
}

const within = (root: string, path: string) =>
  path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);

/** `path` with symlinks resolved as far as it exists; the rest is appended as written. */
function realPathOf(path: string): string {
  let existing = path;
  const rest: Array<string> = [];
  for (;;) {
    try {
      return NodePath.join(NodeFS.realpathSync.native(existing), ...rest.toReversed());
    } catch {
      const parent = NodePath.dirname(existing);
      if (parent === existing) return path;
      rest.push(NodePath.basename(existing));
      existing = parent;
    }
  }
}

function accessOf(roots: LocalRoots, resolved: string): "write" | "read" | "none" {
  if (roots.readWrite.some((root) => within(realPathOf(NodePath.resolve(root)), resolved))) {
    return "write";
  }
  if (roots.readOnly.some((root) => within(realPathOf(NodePath.resolve(root)), resolved))) {
    return "read";
  }
  if (roots.readOnlyFiles?.some((file) => realPathOf(NodePath.resolve(file)) === resolved)) {
    return "read";
  }
  return "none";
}

/**
 * Whether `path` may be read, or also written: decided on the path with its symlinks resolved (as
 * far as it exists) against the roots resolved the same way, so a symlink cannot lead out.
 */
export function localAccess(roots: LocalRoots, path: string): "write" | "read" | "none" {
  return accessOf(roots, realPathOf(NodePath.resolve(path)));
}

const PROBED_FILES = new Set(["/etc/machine-info", "/proc/sys/kernel/osrelease"]);

/**
 * Whether a refused read is one of the host probes the server makes on its own: an executable
 * looked up on PATH, machine and OS identity, or another process's command line. A path that is
 * inside the roots as written but resolves outside (a symlink) is never one.
 */
export function isExpectedProbe(roots: LocalRoots, path: string): boolean {
  const resolved = NodePath.resolve(path);
  if (accessOf(roots, resolved) !== "none") return false;
  const pathDirs = (process.env.PATH ?? "").split(":").filter((dir) => dir.startsWith("/"));
  return (
    PROBED_FILES.has(resolved) ||
    resolved.startsWith("/sys/class/dmi/id/") ||
    /^\/proc\/\d+\/cmdline$/.test(resolved) ||
    pathDirs.some((dir) => NodePath.dirname(resolved) === NodePath.resolve(dir))
  );
}

/** A write through a symlink would land wherever it points, so writes refuse them outright. */
function isSymlink(path: string): boolean {
  try {
    return NodeFS.lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

const refused = (method: string, path: string) =>
  PlatformError.systemError({
    _tag: "PermissionDenied",
    module: "FileSystem",
    method,
    description: "Outside this server's own files.",
    pathOrDescriptor: path,
  });

export function confineLocalFileSystem(
  local: FileSystem.FileSystem,
  roots: LocalRoots,
): FileSystem.FileSystem {
  // Decided when the operation runs, not when it is built: the path may change in between.
  const check = (method: string, write: boolean, ...paths: ReadonlyArray<string>) =>
    Effect.suspend(() => {
      for (const path of paths) {
        const access = localAccess(roots, path);
        if (access === "none" || (write && (access !== "write" || isSymlink(path)))) {
          // The server probes the host at start (shells on PATH, machine info): those reads are
          // expected and stay quiet. Anything else, and every write, is worth a warning.
          const log = !write && isExpectedProbe(roots, path) ? Effect.logDebug : Effect.logWarning;
          return log("Refused a local path under the Padcode router", { method, path }).pipe(
            Effect.andThen(Effect.fail(refused(method, path))),
          );
        }
      }
      return Effect.void;
    });
  const read =
    <A extends ReadonlyArray<unknown>, R, E>(
      method: string,
      run: (path: string, ...rest: A) => Effect.Effect<R, E>,
    ) =>
    (path: string, ...rest: A) =>
      Effect.andThen(check(method, false, path), run(path, ...rest));
  const write =
    <A extends ReadonlyArray<unknown>, R, E>(
      method: string,
      run: (path: string, ...rest: A) => Effect.Effect<R, E>,
    ) =>
    (path: string, ...rest: A) =>
      Effect.andThen(check(method, true, path), run(path, ...rest));
  const inTemp = (method: string, directory: string | undefined) =>
    directory === undefined ? Effect.void : check(method, true, directory);

  return FileSystem.make({
    access: read("access", local.access),
    copy: (from, to, options) =>
      Effect.andThen(
        Effect.andThen(check("copy", false, from), check("copy", true, to)),
        local.copy(from, to, options),
      ),
    copyFile: (from, to) =>
      Effect.andThen(
        Effect.andThen(check("copyFile", false, from), check("copyFile", true, to)),
        local.copyFile(from, to),
      ),
    chmod: write("chmod", local.chmod),
    chown: write("chown", local.chown),
    // A link or symlink is a way out unless both ends are inside.
    link: (from, to) => Effect.andThen(check("link", true, from, to), local.link(from, to)),
    symlink: (target, path) =>
      Effect.andThen(
        check("symlink", true, path, NodePath.resolve(NodePath.dirname(path), target)),
        local.symlink(target, path),
      ),
    lstat: read("lstat", local.lstat),
    makeDirectory: write("makeDirectory", local.makeDirectory),
    makeTempDirectory: (options) =>
      Effect.andThen(
        inTemp("makeTempDirectory", options?.directory),
        local.makeTempDirectory(options),
      ),
    makeTempDirectoryScoped: (options) =>
      Effect.andThen(
        inTemp("makeTempDirectoryScoped", options?.directory),
        local.makeTempDirectoryScoped(options),
      ),
    makeTempFile: (options) =>
      Effect.andThen(inTemp("makeTempFile", options?.directory), local.makeTempFile(options)),
    makeTempFileScoped: (options) =>
      Effect.andThen(
        inTemp("makeTempFileScoped", options?.directory),
        local.makeTempFileScoped(options),
      ),
    open: (path, options) =>
      Effect.andThen(
        check("open", options?.flag !== undefined && options.flag !== "r", path),
        local.open(path, options),
      ),
    readDirectory: read("readDirectory", local.readDirectory),
    readDirectoryEntries: read("readDirectoryEntries", local.readDirectoryEntries),
    readFile: read("readFile", local.readFile),
    readLink: read("readLink", local.readLink),
    realPath: read("realPath", local.realPath),
    remove: write("remove", local.remove),
    rename: (from, to) => Effect.andThen(check("rename", true, from, to), local.rename(from, to)),
    stat: read("stat", local.stat),
    truncate: write("truncate", local.truncate),
    utimes: write("utimes", local.utimes),
    watch: (path, options) => {
      return Stream.unwrap(
        Effect.sync(() =>
          localAccess(roots, path) === "none"
            ? Stream.fail(refused("watch", path))
            : local.watch(path, options),
        ),
      );
    },
    writeFile: write("writeFile", local.writeFile),
  });
}
