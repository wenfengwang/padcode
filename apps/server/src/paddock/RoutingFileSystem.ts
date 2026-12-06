// @effect-diagnostics globalDate:off -- File.Info carries JS Dates.
// @effect-diagnostics nodeBuiltinImport:off -- the temp directory and this module's location.
import * as NodeOS from "node:os";
import * as NodeURL from "node:url";
/**
 * Effect `FileSystem` routing (plan §3.2): `/sandboxes/<agentId>/...` paths go to that sandbox (files
 * API, exec, file watch); all other paths stay on the wrapped local file system. Watches behave like
 * Node's; a Paddock `resync` after the first is reported as an `Update` of every child.
 */
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as PlatformError from "effect/PlatformError";
import * as Queue from "effect/Queue";
import * as Cause from "effect/Cause";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { confineLocalFileSystem, type LocalRoots } from "./confinedFileSystem.ts";
import {
  execChecked,
  execCollect,
  paddockApi,
  parseSandboxPath,
  toPlatformError,
  toSandboxText,
  toSandboxVirtualPath,
  type SandboxLocation,
  type WatchFrame,
} from "./sandboxRemote.ts";

const MODULE = "FileSystem";

const posixDirname = (path: string) => {
  const index = path.lastIndexOf("/");
  return index <= 0 ? "/" : path.slice(0, index);
};
const posixBasename = (path: string) => path.slice(path.lastIndexOf("/") + 1);
const isWithin = (root: string, path: string) =>
  root === "/" ? path.startsWith("/") : path === root || path.startsWith(`${root}/`);
const relativeTo = (root: string, path: string) =>
  path === root ? "" : root === "/" ? path.slice(1) : path.slice(root.length + 1);

const unsupported = (method: string, path: string, description: string) =>
  PlatformError.badArgument({
    module: MODULE,
    method,
    description: `${description} (${path})`,
  });

// == stat

/** `stat --printf`: raw mode in hex, size, times, inode, device, links, owner, blocks. */
const STAT_FORMAT = "%f|%s|%.9Y|%.9X|%W|%i|%d|%h|%u|%g|%b|%B";

const typeOfMode = (mode: number): FileSystem.File.Type => {
  switch (mode & 0o170000) {
    case 0o040000:
      return "Directory";
    case 0o100000:
      return "File";
    case 0o120000:
      return "SymbolicLink";
    case 0o060000:
      return "BlockDevice";
    case 0o020000:
      return "CharacterDevice";
    case 0o010000:
      return "FIFO";
    case 0o140000:
      return "Socket";
    default:
      return "Unknown";
  }
};

const seconds = (value: string): Option.Option<Date> => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0
    ? Option.some(new Date(parsed * 1000))
    : Option.none();
};

/** Parses one `STAT_FORMAT` record. */
export function parseStat(record: string): FileSystem.File.Info {
  const [mode, size, mtime, atime, birth, ino, dev, nlink, uid, gid, blocks, blockSize] = record
    .trim()
    .split("|");
  const rawMode = Number.parseInt(mode ?? "0", 16);
  const bigint = (value: string | undefined) => {
    try {
      return BigInt(value ?? "0");
    } catch {
      return 0n;
    }
  };
  return {
    type: typeOfMode(rawMode),
    mtime: seconds(mtime ?? ""),
    atime: seconds(atime ?? ""),
    birthtime: seconds(birth ?? ""),
    dev: bigint(dev),
    ino: Option.some(bigint(ino)),
    mode: rawMode,
    nlink: Option.some(bigint(nlink)),
    uid: Option.some(Number(uid ?? 0)),
    gid: Option.some(Number(gid ?? 0)),
    rdev: Option.none(),
    size: ByteSize.bytes(bigint(size)),
    blksize: Option.some(ByteSize.bytes(bigint(blockSize))),
    blocks: Option.some(bigint(blocks)),
  };
}

const statRemote = (location: SandboxLocation, follow: boolean, method: string, path: string) =>
  execChecked(
    location.agentId,
    {
      command: ["stat", ...(follow ? ["-L"] : []), `--printf=${STAT_FORMAT}`, "--", location.path],
    },
    { module: MODULE, method, path },
  ).pipe(Effect.map(parseStat));

// == watch

type Subscriber = {
  /** The watched directory, in the sandbox. */
  readonly root: string;
  /** Set for a watch of one file: the directory's entry it reports. */
  readonly file: string | undefined;
  readonly recursive: boolean;
  readonly emit: (event: FileSystem.WatchEvent) => void;
  readonly ready: () => void;
  readonly resync: () => void;
  readonly fail: (cause: unknown) => void;
};

type Upstream = {
  readonly agentId: string;
  readonly dir: string;
  readonly subscribers: Set<Subscriber>;
  readonly close: () => void;
  ready: boolean;
};

const upstreams = new Map<string, Upstream>();
const upstreamKey = (agentId: string, dir: string) => `${agentId}\0${dir}`;

/** The events a change under `subscriber.root` makes for that subscriber. */
function watchEvents(
  subscriber: Pick<Subscriber, "root" | "file" | "recursive">,
  change: Extract<WatchFrame, { type: "change" }>,
): Array<FileSystem.WatchEvent> {
  const named = (path: string): string | undefined => {
    if (!isWithin(subscriber.root, path) || path === subscriber.root) return undefined;
    const relative = relativeTo(subscriber.root, path);
    if (subscriber.file !== undefined) return relative === subscriber.file ? relative : undefined;
    if (!subscriber.recursive && relative.includes("/")) return undefined;
    return relative;
  };
  const events: Array<FileSystem.WatchEvent> = [];
  const push = (tag: FileSystem.WatchEvent["_tag"], path: string | null | undefined) => {
    const name = path ? named(path) : undefined;
    if (name !== undefined) events.push({ _tag: tag, path: name } as FileSystem.WatchEvent);
  };
  switch (change.kind) {
    case "created":
      push("Create", change.path);
      break;
    case "modified":
      push("Update", change.path);
      break;
    case "deleted":
      push("Remove", change.path);
      break;
    case "moved":
      push("Remove", change.path);
      push("Create", change.to);
      break;
  }
  return events;
}

const subscribe = (agentId: string, dir: string, subscriber: Subscriber): (() => void) => {
  // A watch of this directory or one above it already sees everything here.
  for (const upstream of upstreams.values()) {
    if (upstream.agentId === agentId && isWithin(upstream.dir, dir)) {
      upstream.subscribers.add(subscriber);
      if (upstream.ready) subscriber.ready();
      return () => unsubscribe(upstream, subscriber);
    }
  }
  const stream = paddockApi().sandbox.watch(agentId, { path: dir });
  const upstream: Upstream = {
    agentId,
    dir,
    subscribers: new Set([subscriber]),
    close: () => stream.close(),
    ready: false,
  };
  upstreams.set(upstreamKey(agentId, dir), upstream);
  void (async () => {
    try {
      for await (const frame of stream) {
        if (frame.type === "resync") {
          if (!upstream.ready) {
            upstream.ready = true;
            for (const each of upstream.subscribers) each.ready();
          } else {
            for (const each of upstream.subscribers) each.resync();
          }
          continue;
        }
        for (const each of upstream.subscribers) {
          for (const event of watchEvents(each, frame)) each.emit(event);
        }
      }
    } catch (cause) {
      upstreams.delete(upstreamKey(agentId, dir));
      for (const each of upstream.subscribers) each.fail(cause);
    }
  })();
  return () => unsubscribe(upstream, subscriber);
};

const unsubscribe = (upstream: Upstream, subscriber: Subscriber) => {
  upstream.subscribers.delete(subscriber);
  if (upstream.subscribers.size > 0) return;
  const key = upstreamKey(upstream.agentId, upstream.dir);
  if (upstreams.get(key) === upstream) upstreams.delete(key);
  upstream.close();
};

const listNames = async (agentId: string, dir: string, limit = 2000): Promise<Array<string>> => {
  const names: Array<string> = [];
  for await (const entry of paddockApi().files.list(agentId, { path: dir })) {
    names.push(posixBasename(entry.path));
    if (names.length >= limit) break;
  }
  return names;
};

const watchRemote = (location: SandboxLocation, path: string, options?: FileSystem.WatchOptions) =>
  Stream.callback<FileSystem.WatchEvent, PlatformError.PlatformError>((queue) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        let release = () => {};
        let closed = false;
        const start = (root: string, file: string | undefined) => {
          const subscriber: Subscriber = {
            root,
            file,
            recursive: options?.recursive ?? false,
            emit: (event) => void Queue.offerUnsafe(queue, event),
            ready: () => options?.onReady?.(),
            resync: () => {
              // What changed during the gap is unknown: report every entry as updated.
              void (
                file !== undefined ? Promise.resolve([file]) : listNames(location.agentId, root)
              )
                .then((names) => {
                  for (const name of names)
                    Queue.offerUnsafe(queue, { _tag: "Update", path: name });
                })
                .catch(() => undefined);
            },
            fail: (cause) => {
              const status = (cause as { status?: unknown } | undefined)?.status;
              // Paddock watches directories; a file is watched through its directory.
              if (file === undefined && typeof status === "number" && status !== 404 && !closed) {
                release();
                start(posixDirname(location.path), posixBasename(location.path));
                return;
              }
              Queue.failCauseUnsafe(
                queue,
                Cause.fail(toPlatformError(MODULE, "watch", path)(cause)),
              );
            },
          };
          release = subscribe(location.agentId, root, subscriber);
        };
        start(location.path, undefined);
        return () => {
          closed = true;
          release();
        };
      }),
      (release) => Effect.sync(release),
    ),
  );

// == the file system

const readAll = (location: SandboxLocation, path: string, method: string) =>
  Effect.tryPromise({
    try: () => paddockApi().files.read(location.agentId, location.path),
    catch: toPlatformError(MODULE, method, path),
  });

const writeAll = (location: SandboxLocation, path: string, data: Uint8Array, method: string) =>
  Effect.tryPromise({
    try: () => paddockApi().files.write(location.agentId, location.path, data),
    catch: toPlatformError(MODULE, method, path),
  });

const listEntries = (location: SandboxLocation, path: string, recursive: boolean) =>
  Effect.tryPromise({
    try: async () => {
      const entries = [];
      for await (const entry of paddockApi().files.list(location.agentId, {
        path: location.path,
        ...(recursive ? { recursive: true } : {}),
      })) {
        entries.push(entry);
      }
      return entries;
    },
    catch: toPlatformError(MODULE, "readDirectory", path),
  });

const entryType = (type: string): FileSystem.File.Type =>
  type === "file"
    ? "File"
    : type === "directory"
      ? "Directory"
      : type === "symlink"
        ? "SymbolicLink"
        : "Unknown";

const toSeconds = (value: Date | number) =>
  typeof value === "number" ? value : value.getTime() / 1000;

/** The file system of sandbox paths; each method takes paths already known to be sandbox paths. */
const makeRemote = (local: FileSystem.FileSystem) => {
  const run = (
    location: SandboxLocation,
    method: string,
    path: string,
    command: ReadonlyArray<string>,
  ) => execChecked(location.agentId, { command: [...command] }, { module: MODULE, method, path });

  const sameAgent = (
    method: string,
    fromPath: string,
    toPath: string,
  ): Effect.Effect<readonly [SandboxLocation, SandboxLocation], PlatformError.PlatformError> => {
    const from = parseSandboxPath(fromPath);
    const to = parseSandboxPath(toPath);
    if (from && to && from.agentId === to.agentId) return Effect.succeed([from, to] as const);
    return Effect.fail(
      unsupported(method, `${fromPath} -> ${toPath}`, "Both paths must be in one sandbox"),
    );
  };

  const makeTemp = (
    method: string,
    location: SandboxLocation,
    directory: string,
    options: { readonly prefix?: string | undefined; readonly suffix?: string | undefined },
    isDirectory: boolean,
  ) =>
    run(location, method, directory, [
      "mktemp",
      ...(isDirectory ? ["-d"] : []),
      "-p",
      location.path,
      ...(options.suffix ? [`--suffix=${options.suffix}`] : []),
      `${options.prefix ?? "tmp-"}XXXXXX`,
    ]).pipe(Effect.map((created) => toSandboxVirtualPath(location.agentId, created.trim())));

  const removeRemote = (
    location: SandboxLocation,
    path: string,
    options?: { readonly recursive?: boolean | undefined; readonly force?: boolean | undefined },
  ) =>
    Effect.tryPromise({
      try: () =>
        paddockApi().files.delete(
          location.agentId,
          location.path,
          options?.recursive ? { recursive: true } : {},
        ),
      catch: toPlatformError(MODULE, "remove", path),
    }).pipe(
      Effect.catchIf(
        (error) => options?.force === true && error.reason._tag === "NotFound",
        () => Effect.void,
      ),
    );

  const writeFile = Effect.fn("RoutingFileSystem.writeFile")(function* (
    location: SandboxLocation,
    path: string,
    data: Uint8Array,
    options?: {
      readonly flag?: FileSystem.OpenFlag | undefined;
      readonly mode?: number | undefined;
    },
  ) {
    {
      const flag = options?.flag ?? "w";
      if (flag.includes("x")) {
        const exists = yield* statRemote(location, false, "writeFile", path).pipe(
          Effect.as(true),
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed(false),
          ),
        );
        if (exists) {
          return yield* PlatformError.systemError({
            _tag: "AlreadyExists",
            module: MODULE,
            method: "writeFile",
            pathOrDescriptor: path,
          });
        }
      }
      let bytes = data;
      if (flag.includes("a")) {
        const existing = yield* readAll(location, path, "writeFile").pipe(
          Effect.map((content) => content.data),
          Effect.catchIf(
            (error) => error.reason._tag === "NotFound",
            () => Effect.succeed(new Uint8Array()),
          ),
        );
        bytes = Buffer.concat([existing, data]);
      }
      yield* writeAll(location, path, bytes, "writeFile");
      if (options?.mode !== undefined) {
        yield* run(location, "writeFile", path, [
          "chmod",
          options.mode.toString(8),
          "--",
          location.path,
        ]);
      }
    }
  });

  return {
    access: (
      location: SandboxLocation,
      path: string,
      options?: {
        readonly readable?: boolean | undefined;
        readonly writable?: boolean | undefined;
      },
    ) =>
      Effect.flatMap(
        execCollect(
          location.agentId,
          {
            command: [
              "sh",
              "-c",
              '[ -e "$1" ] || [ -L "$1" ] || exit 2; if [ "$2" = 1 ] && [ ! -r "$1" ]; then exit 3; fi; if [ "$3" = 1 ] && [ ! -w "$1" ]; then exit 3; fi',
              "access",
              location.path,
              options?.readable ? "1" : "0",
              options?.writable ? "1" : "0",
            ],
          },
          { module: MODULE, method: "access", path },
        ),
        (result) =>
          result.exitCode === 0
            ? Effect.void
            : Effect.fail(
                PlatformError.systemError({
                  _tag: result.exitCode === 2 ? "NotFound" : "PermissionDenied",
                  module: MODULE,
                  method: "access",
                  pathOrDescriptor: path,
                }),
              ),
      ),
    stat: (location: SandboxLocation, path: string) => statRemote(location, true, "stat", path),
    lstat: (location: SandboxLocation, path: string) => statRemote(location, false, "lstat", path),
    readFile: (location: SandboxLocation, path: string) =>
      Effect.map(readAll(location, path, "readFile"), (content) => content.data),
    stream: (
      location: SandboxLocation,
      path: string,
      options?: {
        readonly bytesToRead?: ByteSize.Input | undefined;
        readonly offset?: ByteSize.Input | undefined;
      },
    ) =>
      Stream.unwrap(
        Effect.map(
          Effect.tryPromise({
            try: () => {
              const bytes = (input: ByteSize.Input) =>
                Number(ByteSize.toBigInt(ByteSize.fromInputUnsafe(input)));
              const start = options?.offset === undefined ? 0 : bytes(options.offset);
              const count =
                options?.bytesToRead === undefined ? undefined : bytes(options.bytesToRead);
              const ranged = start > 0 || count !== undefined;
              return paddockApi().files.read(
                location.agentId,
                location.path,
                ranged
                  ? {
                      range: count === undefined ? { start } : { start, end: start + count - 1 },
                    }
                  : {},
              );
            },
            catch: toPlatformError(MODULE, "stream", path),
          }),
          (content) => (content.data.length === 0 ? Stream.empty : Stream.make(content.data)),
        ),
      ),
    writeFile,
    sink: (
      location: SandboxLocation,
      path: string,
      options?: {
        readonly flag?: FileSystem.OpenFlag | undefined;
        readonly mode?: number | undefined;
      },
    ) =>
      Sink.suspend(() => {
        const chunks: Array<Uint8Array> = [];
        return Sink.forEach((chunk: Uint8Array) => Effect.sync(() => void chunks.push(chunk))).pipe(
          Sink.mapEffect(() => writeFile(location, path, Buffer.concat(chunks), options)),
        );
      }),
    readDirectory: (
      location: SandboxLocation,
      path: string,
      options?: { readonly recursive?: boolean | undefined },
    ) =>
      Effect.map(listEntries(location, path, options?.recursive ?? false), (entries) =>
        entries
          .map((entry) => relativeTo(location.path, entry.path))
          .filter((name) => name.length > 0),
      ),
    readDirectoryEntries: (location: SandboxLocation, path: string) =>
      Effect.map(listEntries(location, path, false), (entries) =>
        entries.map((entry) => ({ name: posixBasename(entry.path), type: entryType(entry.type) })),
      ),
    readLink: (location: SandboxLocation, path: string) =>
      Effect.map(run(location, "readLink", path, ["readlink", "--", location.path]), (target) =>
        target.replace(/\n$/, ""),
      ),
    realPath: (location: SandboxLocation, path: string) =>
      Effect.map(run(location, "realPath", path, ["realpath", "-e", "--", location.path]), (real) =>
        toSandboxVirtualPath(location.agentId, real.replace(/\n$/, "")),
      ),
    makeDirectory: (
      location: SandboxLocation,
      path: string,
      options?: { readonly recursive?: boolean | undefined; readonly mode?: number | undefined },
    ) =>
      Effect.asVoid(
        run(location, "makeDirectory", path, [
          "mkdir",
          ...(options?.recursive ? ["-p"] : []),
          ...(options?.mode !== undefined ? ["-m", options.mode.toString(8)] : []),
          "--",
          location.path,
        ]),
      ),
    makeTemp,
    remove: removeRemote,
    rename: (fromPath: string, toPath: string) =>
      Effect.flatMap(sameAgent("rename", fromPath, toPath), ([from, to]) =>
        Effect.asVoid(run(from, "rename", fromPath, ["mv", "-fT", "--", from.path, to.path])),
      ),
    copy: (
      fromPath: string,
      toPath: string,
      options?: {
        readonly overwrite?: boolean | undefined;
        readonly preserveTimestamps?: boolean | undefined;
      },
    ) =>
      Effect.flatMap(sameAgent("copy", fromPath, toPath), ([from, to]) =>
        Effect.asVoid(
          run(from, "copy", fromPath, [
            "cp",
            "-RT",
            ...(options?.overwrite ? [] : ["-n"]),
            ...(options?.preserveTimestamps ? ["-p"] : []),
            "--",
            from.path,
            to.path,
          ]),
        ),
      ),
    copyFile: (fromPath: string, toPath: string) => {
      const from = parseSandboxPath(fromPath);
      const to = parseSandboxPath(toPath);
      if (from && to && from.agentId === to.agentId) {
        return Effect.asVoid(run(from, "copyFile", fromPath, ["cp", "--", from.path, to.path]));
      }
      // Across hosts: read one side and write the other.
      const read = from
        ? Effect.map(readAll(from, fromPath, "copyFile"), (content) => content.data)
        : local.readFile(fromPath);
      return Effect.flatMap(read, (data) =>
        to ? Effect.asVoid(writeAll(to, toPath, data, "copyFile")) : local.writeFile(toPath, data),
      );
    },
    chmod: (location: SandboxLocation, path: string, mode: number) =>
      Effect.asVoid(run(location, "chmod", path, ["chmod", mode.toString(8), "--", location.path])),
    chown: (location: SandboxLocation, path: string, uid: number, gid: number) =>
      Effect.asVoid(run(location, "chown", path, ["chown", `${uid}:${gid}`, "--", location.path])),
    link: (fromPath: string, toPath: string) =>
      Effect.flatMap(sameAgent("link", fromPath, toPath), ([from, to]) =>
        Effect.asVoid(run(from, "link", fromPath, ["ln", "--", from.path, to.path])),
      ),
    symlink: (target: string, location: SandboxLocation, path: string) =>
      Effect.flatMap(
        Effect.try({
          try: () => toSandboxText(target, location.agentId),
          catch: () => unsupported("symlink", target, "The target is in another sandbox"),
        }),
        (sandboxTarget) =>
          Effect.asVoid(
            run(location, "symlink", path, ["ln", "-s", "--", sandboxTarget, location.path]),
          ),
      ),
    truncate: (location: SandboxLocation, path: string, length?: number) =>
      Effect.asVoid(
        run(location, "truncate", path, [
          "truncate",
          "-s",
          String(length ?? 0),
          "--",
          location.path,
        ]),
      ),
    utimes: (location: SandboxLocation, path: string, atime: Date | number, mtime: Date | number) =>
      Effect.asVoid(
        run(location, "utimes", path, [
          "sh",
          "-c",
          'touch -c -a -d "@$1" -- "$3" && touch -c -m -d "@$2" -- "$3"',
          "utimes",
          String(toSeconds(atime)),
          String(toSeconds(mtime)),
          location.path,
        ]),
      ),
    watch: watchRemote,
  };
};

/**
 * Wraps `local`: sandbox paths go to Paddock, everything else to `local`. Exported for tests;
 * the server installs it with `layer`.
 */
export const makeRoutingFileSystem = (local: FileSystem.FileSystem): FileSystem.FileSystem => {
  const remote = makeRemote(local);
  const at = <A>(path: string, onRemote: (location: SandboxLocation) => A, onLocal: () => A): A => {
    const location = parseSandboxPath(path);
    return location ? onRemote(location) : onLocal();
  };
  const tempIn = <A>(
    method: string,
    directory: string | undefined,
    onRemote: (location: SandboxLocation, directory: string) => A,
    onLocal: () => A,
  ) => {
    const location = directory === undefined ? undefined : parseSandboxPath(directory);
    return location && directory !== undefined ? onRemote(location, directory) : onLocal();
  };
  const anyRemote = (...paths: ReadonlyArray<string>) =>
    paths.some((path) => parseSandboxPath(path) !== undefined);

  const base = FileSystem.make({
    access: (path, options) =>
      at(
        path,
        (location) => remote.access(location, path, options),
        () => local.access(path, options),
      ),
    copy: (fromPath, toPath, options) =>
      anyRemote(fromPath, toPath)
        ? remote.copy(fromPath, toPath, options)
        : local.copy(fromPath, toPath, options),
    copyFile: (fromPath, toPath) =>
      anyRemote(fromPath, toPath)
        ? remote.copyFile(fromPath, toPath)
        : local.copyFile(fromPath, toPath),
    chmod: (path, mode) =>
      at(
        path,
        (location) => remote.chmod(location, path, mode),
        () => local.chmod(path, mode),
      ),
    chown: (path, uid, gid) =>
      at(
        path,
        (location) => remote.chown(location, path, uid, gid),
        () => local.chown(path, uid, gid),
      ),
    link: (fromPath, toPath) =>
      anyRemote(fromPath, toPath) ? remote.link(fromPath, toPath) : local.link(fromPath, toPath),
    lstat: (path) =>
      at(
        path,
        (location) => remote.lstat(location, path),
        () => local.lstat(path),
      ),
    makeDirectory: (path, options) =>
      at(
        path,
        (location) => remote.makeDirectory(location, path, options),
        () => local.makeDirectory(path, options),
      ),
    makeTempDirectory: (options) =>
      tempIn(
        "makeTempDirectory",
        options?.directory,
        (location, directory) =>
          remote.makeTemp("makeTempDirectory", location, directory, options ?? {}, true),
        () => local.makeTempDirectory(options),
      ),
    makeTempDirectoryScoped: (options) =>
      tempIn(
        "makeTempDirectoryScoped",
        options?.directory,
        (location, directory) =>
          Effect.acquireRelease(
            remote.makeTemp("makeTempDirectoryScoped", location, directory, options ?? {}, true),
            (created) =>
              Effect.ignore(
                at(
                  created,
                  (inner) => remote.remove(inner, created, { recursive: true, force: true }),
                  () => Effect.void,
                ),
              ),
          ),
        () => local.makeTempDirectoryScoped(options),
      ),
    makeTempFile: (options) =>
      tempIn(
        "makeTempFile",
        options?.directory,
        (location, directory) =>
          remote.makeTemp("makeTempFile", location, directory, options ?? {}, false),
        () => local.makeTempFile(options),
      ),
    makeTempFileScoped: (options) =>
      tempIn(
        "makeTempFileScoped",
        options?.directory,
        (location, directory) =>
          Effect.acquireRelease(
            remote.makeTemp("makeTempFileScoped", location, directory, options ?? {}, false),
            (created) =>
              Effect.ignore(
                at(
                  created,
                  (inner) => remote.remove(inner, created, { force: true }),
                  () => Effect.void,
                ),
              ),
          ),
        () => local.makeTempFileScoped(options),
      ),
    open: (path, options) =>
      at(
        path,
        () =>
          Effect.fail(
            unsupported("open", path, "File handles are not available for sandbox paths"),
          ) as Effect.Effect<FileSystem.File, PlatformError.PlatformError, Scope.Scope>,
        () => local.open(path, options),
      ),
    readDirectory: (path, options) =>
      at(
        path,
        (location) => remote.readDirectory(location, path, options),
        () => local.readDirectory(path, options),
      ),
    readDirectoryEntries: (path) =>
      at(
        path,
        (location) => remote.readDirectoryEntries(location, path),
        () => local.readDirectoryEntries(path),
      ),
    readFile: (path) =>
      at(
        path,
        (location) => remote.readFile(location, path),
        () => local.readFile(path),
      ),
    readLink: (path) =>
      at(
        path,
        (location) => remote.readLink(location, path),
        () => local.readLink(path),
      ),
    realPath: (path) =>
      at(
        path,
        (location) => remote.realPath(location, path),
        () => local.realPath(path),
      ),
    remove: (path, options) =>
      at(
        path,
        (location) => remote.remove(location, path, options),
        () => local.remove(path, options),
      ),
    rename: (oldPath, newPath) =>
      anyRemote(oldPath, newPath)
        ? remote.rename(oldPath, newPath)
        : local.rename(oldPath, newPath),
    stat: (path) =>
      at(
        path,
        (location) => remote.stat(location, path),
        () => local.stat(path),
      ),
    symlink: (target, path) =>
      at(
        path,
        (location) => remote.symlink(target, location, path),
        () => local.symlink(target, path),
      ),
    truncate: (path, length) =>
      at(
        path,
        (location) => remote.truncate(location, path, length),
        () => local.truncate(path, length),
      ),
    utimes: (path, atime, mtime) =>
      at(
        path,
        (location) => remote.utimes(location, path, atime, mtime),
        () => local.utimes(path, atime, mtime),
      ),
    watch: (path, options) =>
      at(
        path,
        (location) => remote.watch(location, path, options),
        () => local.watch(path, options),
      ),
    writeFile: (path, data, options) =>
      at(
        path,
        (location) => remote.writeFile(location, path, data, options),
        () => local.writeFile(path, data, options),
      ),
  });
  // `make` derives these from `open`, which sandbox paths do not have.
  return {
    ...base,
    stream: (path, options) =>
      at(
        path,
        (location) => remote.stream(location, path, options),
        () => local.stream(path, options),
      ),
    sink: (path, options) =>
      at(
        path,
        (location) => remote.sink(location, path, options),
        () => local.sink(path, options),
      ),
  };
};

export const layer = Layer.effect(
  FileSystem.FileSystem,
  Effect.gen(function* () {
    const local = yield* FileSystem.FileSystem;
    const config = yield* ServerConfig.ServerConfig;
    return makeRoutingFileSystem(
      config.routerSecret === undefined
        ? local
        : confineLocalFileSystem(local, routerLocalRoots(config.baseDir)),
    );
  }),
);

/**
 * Under the Padcode router the local file system is the server's own home, its TMPDIR inside it,
 * and (read-only) the installed app (see routerMode.ts).
 */
export const routerLocalRoots = (baseDir: string): LocalRoots => ({
  readWrite: [baseDir, NodeOS.tmpdir()],
  // `/etc/t3code`: the managed policy the server must read.
  readOnly: [APP_ROOT, "/etc/t3code"],
  // Host, own-process and own-cgroup figures only: never another process's files.
  readOnlyFiles: [
    "/dev/null",
    "/dev/urandom",
    "/proc/meminfo",
    "/proc/loadavg",
    "/proc/stat",
    "/proc/uptime",
    "/proc/cpuinfo",
    "/proc/pressure/cpu",
    "/proc/pressure/memory",
    "/proc/pressure/io",
    "/proc/self/stat",
    "/proc/self/status",
    "/proc/self/statm",
    "/proc/self/cgroup",
    "/sys/fs/cgroup/cpu.max",
    "/sys/fs/cgroup/cpu.stat",
    "/sys/fs/cgroup/memory.max",
    "/sys/fs/cgroup/memory.current",
    "/sys/fs/cgroup/memory.stat",
  ],
});

/** The installed app: the directory above the server bundle (`/app` in the image). */
const APP_ROOT = NodeURL.fileURLToPath(new URL("..", import.meta.url));
