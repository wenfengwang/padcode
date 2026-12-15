// @effect-diagnostics globalTimers:off - The lookup is repeated on a timer while it is mounted.
import { EnvironmentId } from "@t3tools/contracts";
import { getProjectFaviconResourceKey } from "@t3tools/shared/projectFavicon";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";

import type { GitExec } from "../paddockGit.ts";
import {
  PROJECT_FAVICON_MAX_SOURCE_BYTES,
  type ProjectFaviconCache,
  type ProjectFaviconTarget,
} from "../projectFaviconCache.ts";
import type { PaddockResourceUrls } from "./paddockResourceUrls.ts";
import { backgroundRead, type PaddockSandboxActivity } from "./paddockSandbox.ts";

/** Where a project keeps its icon, best first; Flutter's default icon ranks last. */
export const PROJECT_FAVICON_CANDIDATES = [
  "favicon.svg",
  "favicon.ico",
  "favicon.png",
  "public/favicon.svg",
  "public/favicon.ico",
  "public/favicon.png",
  "app/favicon.ico",
  "app/favicon.png",
  "app/icon.svg",
  "app/icon.png",
  "app/icon.ico",
  "src/favicon.ico",
  "src/favicon.svg",
  "src/app/favicon.ico",
  "src/app/icon.svg",
  "src/app/icon.png",
  "assets/icon.svg",
  "assets/icon.png",
  "assets/logo.svg",
  "assets/logo.png",
  ".idea/icon.svg",
  "Resources/AppIcon.icns",
  "AppIcon.icns",
  "web/favicon.png",
] as const;

const LOOKUP_SCRIPT = 'for f in "$@"; do if [ -f "$f" ]; then cksum -- "$f"; exit 0; fi; done';
const LOOKUP_TIMEOUT_SECONDS = 30;
const FOUND_TTL_MS = 15 * 60_000;
const MISSING_TTL_MS = 2 * 60_000;
const IDLE_TTL_MS = 5 * 60_000;

export class ProjectFaviconLookupError extends Schema.TaggedError<ProjectFaviconLookupError>()(
  "ProjectFaviconLookupError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

const isLookupError = Schema.is(ProjectFaviconLookupError);

/** A project's icon file, with a revision that changes with its contents. */
export interface ProjectFaviconFile {
  readonly path: string;
  readonly size: number;
  readonly revision: string;
}

/** The file the lookup found, from the `cksum` line it printed: checksum, size and path. */
export function parseProjectFaviconLookup(stdout: string): ProjectFaviconFile | null {
  const match = /^(\d+) (\d+) (.+)$/.exec(stdout.split("\n", 1)[0] ?? "");
  return match === null
    ? null
    : { path: match[3]!, size: Number(match[2]), revision: `${match[1]}-${match[2]}` };
}

/**
 * Project icons found in an agent's sandbox: the project's chosen icon, else the first
 * conventional icon file. Looking never wakes the sandbox; the icon is read through the
 * resource URLs and cached as an image that shows while the sandbox sleeps.
 */
export function createPaddockProjectFavicons(options: {
  readonly exec: (environmentId: EnvironmentId) => GitExec;
  readonly sandbox: PaddockSandboxActivity;
  readonly resourceUrls: Pick<PaddockResourceUrls, "view" | "retry">;
  readonly imageCache: ProjectFaviconCache;
  readonly registry: AtomRegistry.AtomRegistry;
}) {
  const { imageCache, resourceUrls } = options;
  const decodeKey = Schema.decodeUnknownSync(
    Schema.Tuple([EnvironmentId, Schema.String, Schema.NullOr(Schema.String)]),
  );
  const targetOf = (key: string): ProjectFaviconTarget => {
    const [environmentId, cwd, faviconPath] = decodeKey(JSON.parse(key));
    return { environmentId, cwd, faviconPath };
  };
  const keyOf = (target: ProjectFaviconTarget) =>
    getProjectFaviconResourceKey(target.environmentId, target.cwd, target.faviconPath);

  const lookupFamily = Atom.family((key: string) => {
    const target = targetOf(key);
    const candidates = [
      ...(target.faviconPath ? [target.faviconPath] : []),
      ...PROJECT_FAVICON_CANDIDATES,
    ];
    return Atom.make((get) => {
      const lookAgain = (afterMs: number) => {
        const again = setTimeout(() => get.refreshSelf(), afterMs);
        get.addFinalizer(() => clearTimeout(again));
      };
      return backgroundRead(
        options.sandbox,
        get,
        target.environmentId,
        `project-favicon:${key}`,
        Effect.tryPromise({
          try: async () => {
            const result = await options.exec(target.environmentId)({
              command: ["sh", "-c", LOOKUP_SCRIPT, "sh", ...candidates],
              cwd: target.cwd,
              timeoutSeconds: LOOKUP_TIMEOUT_SECONDS,
            });
            if (result.exitCode !== 0) {
              throw new ProjectFaviconLookupError({
                message: result.stderr.trim() || `cksum exited with ${result.exitCode}`,
              });
            }
            return parseProjectFaviconLookup(result.stdout);
          },
          catch: (cause) =>
            isLookupError(cause)
              ? cause
              : new ProjectFaviconLookupError({
                  message: cause instanceof Error ? cause.message : String(cause),
                  cause,
                }),
        }),
      ).pipe(
        Effect.onExit((exit) =>
          Effect.sync(() => {
            if (Exit.hasInterrupts(exit)) return;
            lookAgain(Exit.isSuccess(exit) && exit.value !== null ? FOUND_TTL_MS : MISSING_TTL_MS);
          }),
        ),
      );
    }).pipe(Atom.setIdleTTL(IDLE_TTL_MS), Atom.withLabel(`project-favicon:lookup:${key}`));
  });
  const unloadable = new Set<string>();

  const fileResource = (target: ProjectFaviconTarget, file: ProjectFaviconFile) =>
    ({ _tag: "draft-workspace-file", cwd: target.cwd, path: file.path }) as const;
  const fileUrlAtom = (target: ProjectFaviconTarget, file: ProjectFaviconFile) =>
    resourceUrls.view(target.environmentId, fileResource(target, file), file.revision);

  const urlFamily = Atom.family((key: string) => {
    const target = targetOf(key);
    const image = Atom.make((get) =>
      Effect.gen(function* () {
        const file = yield* get.result(lookupFamily(key));
        if (file === null) {
          return yield* Effect.promise((signal) => imageCache.resolve(target, null, signal));
        }
        const cached = yield* Effect.promise(() => imageCache.cached(target, file.revision));
        if (cached !== null) return cached;
        const unloadableKey = `${key}@${file.revision}`;
        if (file.size > PROJECT_FAVICON_MAX_SOURCE_BYTES || unloadable.has(unloadableKey)) {
          return null;
        }
        const { url } = yield* get.result(fileUrlAtom(target, file));
        const image = yield* Effect.promise((signal) =>
          imageCache.resolve(target, { url, revision: file.revision }, signal),
        );
        if (image === null) unloadable.add(unloadableKey);
        return image;
      }),
    ).pipe(Atom.setIdleTTL(IDLE_TTL_MS), Atom.withLabel(`project-favicon:image:${key}`));
    const stored = Atom.make(
      Effect.promise(async () => {
        await imageCache.hydrate();
        return imageCache.peek(target);
      }),
    ).pipe(Atom.withLabel(`project-favicon:stored:${key}`));
    return Atom.make((get): string | null => {
      const result = get(image);
      if (AsyncResult.isSuccess(result)) return result.value;
      return AsyncResult.getOrElse(get(stored), () => null);
    }).pipe(Atom.withLabel(`project-favicon:${key}`));
  });

  /** The project's icon URL; null while there is none to show. */
  const urlAtom = (target: ProjectFaviconTarget) => urlFamily(keyOf(target));

  /** Looks for the project's icon again and reads the file it found again. */
  const refresh = (target: ProjectFaviconTarget) => {
    const lookup = lookupFamily(keyOf(target));
    const found = options.registry.get(lookup);
    if (AsyncResult.isSuccess(found) && found.value !== null) {
      void resourceUrls.retry(target.environmentId, fileResource(target, found.value), {
        revision: found.value.revision,
        evict: true,
        wake: false,
      });
    }
    options.registry.refresh(lookup);
  };

  return { urlAtom, refresh };
}
