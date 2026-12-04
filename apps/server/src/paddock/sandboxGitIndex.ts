/**
 * The index-lock steps of `GitVcsDriverCore` for a repository in a Paddock sandbox. T3 does them
 * with synchronous `node:fs` calls on the server's disk, which cannot reach a sandbox, so for a
 * `/sandboxes/...` index each step is one exec in the sandbox, doing the same thing there.
 */
import * as Effect from "effect/Effect";

import { execChecked, parseSandboxPath } from "./sandboxRemote.ts";

const context = (method: string, path: string) => ({ module: "GitIndex", method, path });

const run = (method: string, path: string, script: string, args: ReadonlyArray<string>) =>
  Effect.suspend(() => {
    const location = parseSandboxPath(path);
    if (!location) return Effect.die(new Error(`Not a sandbox path: ${path}`));
    const inSandbox = args.map((arg) => parseSandboxPath(arg)?.path ?? arg);
    return execChecked(
      location.agentId,
      { command: ["sh", "-c", script, method, ...inSandbox] },
      context(method, path),
    );
  });

/** The size, inode and modification time of the index, to tell whether it changed. */
export const indexStamp = (indexPath: string) =>
  run("indexStamp", indexPath, 'stat -c %s:%i:%.9Y -- "$1"', [indexPath]).pipe(
    Effect.map((stdout) => stdout.trim()),
  );

/**
 * Takes the lock by hard-linking the refreshed copy to it, which fails when the lock exists; then
 * swaps the copy in when the index is still the one copied (`stamp`), or drops the lock.
 */
export const swapRefreshedIndex = (input: {
  readonly copyPath: string;
  readonly lockPath: string;
  readonly indexPath: string;
  readonly stamp: string;
}) =>
  Effect.asVoid(
    run(
      "swapRefreshedIndex",
      input.indexPath,
      'ln -- "$1" "$2" || exit 3; if [ "$(stat -c %s:%i:%.9Y -- "$3")" = "$4" ]; then mv -f -- "$2" "$3"; else rm -f -- "$2"; fi',
      [input.copyPath, input.lockPath, input.indexPath, input.stamp],
    ),
  );

/**
 * Copies the index to its lock, failing when the lock exists, and gives the copy the index's
 * times so Git does not trust racily clean entries.
 */
export const lockIndexCopy = (indexPath: string, lockPath: string) =>
  Effect.asVoid(
    run(
      "lockIndexCopy",
      indexPath,
      'set -C; cat -- "$1" > "$2" || exit 3; touch -r "$1" -- "$2" || { rm -f -- "$2"; exit 4; }',
      [indexPath, lockPath],
    ),
  );
