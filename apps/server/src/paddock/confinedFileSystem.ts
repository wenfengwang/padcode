// @effect-diagnostics nodeBuiltinImport:off -- lexical path resolution only, no I/O.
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
}

const within = (root: string, path: string) =>
  path === root || path.startsWith(root.endsWith("/") ? root : `${root}/`);

/** Whether `path` (resolved against the working directory) may be read, or also written. */
export function localAccess(roots: LocalRoots, path: string): "write" | "read" | "none" {
  const resolved = NodePath.resolve(path);
  if (roots.readWrite.some((root) => within(NodePath.resolve(root), resolved))) return "write";
  if (roots.readOnly.some((root) => within(NodePath.resolve(root), resolved))) return "read";
  return "none";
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
  const check = (method: string, write: boolean, ...paths: ReadonlyArray<string>) => {
    for (const path of paths) {
      const access = localAccess(roots, path);
      if (access === "none" || (write && access !== "write")) {
        return Effect.fail(refused(method, path));
      }
    }
    return Effect.void;
  };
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
      const access = localAccess(roots, path);
      return access === "none" ? Stream.fail(refused("watch", path)) : local.watch(path, options);
    },
    writeFile: write("writeFile", local.writeFile),
  });
}
