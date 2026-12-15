// @effect-diagnostics globalTimers:off globalDate:off - Replaced URLs are released on a timer, outside an Effect runtime.
import type { PaddockClient } from "@paddockai/client";
import type {
  AssetResource,
  EnvironmentId,
  OrchestrationV2TurnItem,
  ThreadId,
} from "@t3tools/contracts";
import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { type M, msg } from "gt-i18n";

import {
  agentFileChunks,
  AgentFileTooLargeError,
  agentFolderPath,
  agentSandboxPath,
} from "../agentFiles.ts";
import { paddockSessionIdOf } from "../paddockChildThreadRef.ts";
import { paddockAttachmentMessageId } from "../paddockTimeline.ts";
import { type PaddockSandboxActivity, sandboxWakeFailureText } from "./paddockSandbox.ts";

const REPLACED_URL_RELEASE_MS = 60_000;
const URL_LIFETIME_MS = 24 * 60 * 60_000;
const IDLE_TTL_MS = 60_000;

export type PaddockFileResource = Extract<
  AssetResource,
  { _tag: "workspace-file" | "media-file" | "draft-workspace-file" }
>;

export type PaddockAttachmentResource = Extract<AssetResource, { _tag: "attachment" }> & {
  readonly threadId: ThreadId;
};

/** A resource whose bytes Paddock holds: an agent's sandbox file, or a session input's attachment. */
export type PaddockResource = PaddockFileResource | PaddockAttachmentResource;

function isPaddockFileResource(resource: AssetResource): resource is PaddockFileResource {
  return (
    resource._tag === "workspace-file" ||
    resource._tag === "media-file" ||
    resource._tag === "draft-workspace-file"
  );
}

export function isPaddockResource(resource: AssetResource): resource is PaddockResource {
  return (
    isPaddockFileResource(resource) ||
    (resource._tag === "attachment" && resource.threadId !== undefined)
  );
}

/**
 * The images a tool returned, as URLs of the bytes its Paddock entry carries inline: a Paddock
 * tool result keeps them, so showing one reads nothing.
 */
export function toolOutputImageUrls(
  item: OrchestrationV2TurnItem,
): ReadonlyArray<{ readonly index: number; readonly url: string }> {
  if (item.type !== "dynamic_tool") return [];
  return toolOutputImages(item.output).flatMap((image, index) =>
    image.data === undefined ? [] : [{ index, url: `data:${image.mimeType};base64,${image.data}` }],
  );
}

export class PaddockResourceError extends Schema.TaggedError<PaddockResourceError>()(
  "PaddockResourceError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export interface PaddockResourceUrl {
  readonly url: string;
  readonly readAt: number;
  readonly expiresAt: number;
}

export interface PaddockResourceFile {
  readonly name: string;
  readonly mimeType: string;
}

/** Where a platform keeps a resource's bytes and the URL it loads them from. */
export interface PaddockResourceStore {
  readonly save: (file: PaddockResourceFile, chunks: AsyncIterable<Uint8Array>) => Promise<string>;
  readonly release: (url: string) => void;
}

const isTooLarge = Schema.is(AgentFileTooLargeError);
const isResourceError = Schema.is(PaddockResourceError);

type ResourceRef =
  | { readonly kind: "file"; readonly path: string }
  | {
      readonly kind: "attachment";
      readonly sessionId: string;
      readonly messageId: string;
      readonly name: string;
    };

function extensionMimeType(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : (hostPreviewMimeTypeFromExtension(name.slice(dot)) ?? "");
}

function refFile(ref: ResourceRef): PaddockResourceFile {
  const name = ref.kind === "attachment" ? ref.name : ref.path.slice(ref.path.lastIndexOf("/") + 1);
  return { name, mimeType: extensionMimeType(name) };
}

/**
 * URLs of Paddock resources, read in byte ranges from the agent's sandbox (an attachment is a
 * sandbox file too). Rendering never wakes the sandbox: a URL atom reads once it is awake or the
 * user acted on the agent. The store keeps the bytes; a URL is released when its atom is
 * dropped or a newer one replaces it.
 */
export function createPaddockResourceUrls(options: {
  readonly paddock: () => PaddockClient;
  readonly sandbox: PaddockSandboxActivity;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly sessionCwd: (
    environmentId: EnvironmentId,
    sessionId: string,
  ) => string | null | undefined;
  readonly store: PaddockResourceStore;
  readonly maxBytes: number;
  readonly m: M;
}) {
  const { sandbox, store } = options;

  const filePath = (environmentId: EnvironmentId, resource: PaddockFileResource): string => {
    if (resource._tag === "draft-workspace-file")
      return agentSandboxPath(resource.cwd, resource.path);
    if (resource.path.startsWith("/")) return resource.path;
    const cwd = options.sessionCwd(environmentId, paddockSessionIdOf(resource.threadId));
    return agentSandboxPath(agentFolderPath(cwd), resource.path);
  };

  const resourceRef = (environmentId: EnvironmentId, resource: PaddockResource): ResourceRef => {
    if (resource._tag !== "attachment")
      return { kind: "file", path: filePath(environmentId, resource) };
    return {
      kind: "attachment",
      sessionId: paddockSessionIdOf(resource.threadId),
      messageId: paddockAttachmentMessageId(resource.attachmentId),
      name: resource.fileName ?? "",
    };
  };

  const describe = (environmentId: EnvironmentId, cause: unknown): string => {
    if (sandbox.reportFailure(environmentId, cause)) {
      const failure = sandbox.wakeFailure(environmentId);
      if (failure !== null)
        return sandboxWakeFailureText(failure, failure.retryAt <= Date.now(), options.m);
    }
    if (isTooLarge(cause)) return options.m(msg("This file is too large to open."));
    return cause instanceof Error ? cause.message : String(cause);
  };

  const save = async (
    environmentId: EnvironmentId,
    ref: ResourceRef,
    signal?: AbortSignal,
  ): Promise<string> => {
    const request = signal ? { signal } : {};
    const read =
      ref.kind === "file"
        ? (range: { readonly start: number; readonly end: number }) =>
            options.paddock().agent(environmentId).files.read(ref.path, { range }, request)
        : (range: { readonly start: number; readonly end: number }) =>
            options
              .paddock()
              .session(ref.sessionId)
              .readAttachment(ref.messageId, ref.name, { range }, request);
    try {
      return await store.save(refFile(ref), agentFileChunks(read, { maxBytes: options.maxBytes }));
    } catch (cause) {
      throw new PaddockResourceError({ message: describe(environmentId, cause), cause });
    }
  };

  const releaseLater = (url: string) =>
    setTimeout(() => store.release(url), REPLACED_URL_RELEASE_MS);

  const toError = (cause: unknown) =>
    isResourceError(cause) ? cause : new PaddockResourceError({ message: String(cause), cause });

  const mountedKeys = new Map<string, Set<string>>();

  const urlFamily = Atom.family((key: string) => {
    const [environmentId, ref] = JSON.parse(key) as [EnvironmentId, ResourceRef, unknown];
    const refKey = JSON.stringify([environmentId, ref]);
    return Atom.make((get) => {
      let waiting = true;
      const keys = mountedKeys.get(refKey) ?? new Set<string>();
      mountedKeys.set(refKey, keys);
      keys.add(key);
      get.addFinalizer(() => {
        keys.delete(key);
        if (keys.size === 0) mountedKeys.delete(refKey);
      });
      get.addFinalizer(
        sandbox.onAwake(environmentId, () => {
          if (waiting) get.refreshSelf();
        }),
      );
      const read = Effect.tryPromise({
        try: (signal) => save(environmentId, ref, signal),
        catch: toError,
      }).pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            waiting = true;
          }),
        ),
        Effect.flatMap((url) =>
          Effect.map(Clock.currentTimeMillis, (now): PaddockResourceUrl => {
            get.addFinalizer(() => releaseLater(url));
            return { url, readAt: now, expiresAt: now + URL_LIFETIME_MS };
          }),
        ),
      );
      return Effect.promise(() => sandbox.isAwake(environmentId).catch(() => false)).pipe(
        Effect.flatMap((awake) => {
          if (!awake) return Effect.never;
          waiting = false;
          return read;
        }),
      );
    }).pipe(Atom.setIdleTTL(IDLE_TTL_MS), Atom.withLabel(`paddock-resource-url:${key}`));
  });

  /** A resource's URL per revision; a new revision reads the bytes again. */
  const urlAtom = (
    environmentId: EnvironmentId,
    resource: PaddockResource,
    revision?: string | null,
  ) =>
    urlFamily(
      JSON.stringify([environmentId, resourceRef(environmentId, resource), revision ?? null]),
    );

  /** The URLs of several resources, in order; null until read. */
  const urlListFamily = Atom.family((key: string) =>
    Atom.make((get) =>
      (JSON.parse(key) as string[]).map((member) => {
        const result = get(urlFamily(member));
        return AsyncResult.isSuccess(result) ? result.value.url : null;
      }),
    ).pipe(Atom.withLabel(`paddock-resource-urls:${key}`)),
  );
  const urlListAtom = (environmentId: EnvironmentId, resources: ReadonlyArray<PaddockResource>) =>
    urlListFamily(
      JSON.stringify(
        resources.map((resource) =>
          JSON.stringify([environmentId, resourceRef(environmentId, resource), null]),
        ),
      ),
    );

  const settledUrl = (
    atom: Atom.Atom<AsyncResult.AsyncResult<PaddockResourceUrl, PaddockResourceError>>,
  ): Promise<string> =>
    new Promise((resolve, reject) => {
      let done = false;
      const unsubscribe = options.registry.subscribe(
        atom,
        (result) => {
          if (done || result.waiting || result._tag === "Initial") return;
          done = true;
          queueMicrotask(() => unsubscribe());
          if (result._tag === "Success") resolve(result.value.url);
          else {
            const cause = Cause.squash(result.cause);
            reject(
              new Error(
                isResourceError(cause)
                  ? cause.message
                  : options.m(msg("The file could not be loaded. Try again.")),
              ),
            );
          }
        },
        { immediate: true },
      );
    });

  const minted = new Map<string, string>();

  const mintedKey = (environmentId: EnvironmentId, resource: PaddockResource, purpose: string) =>
    JSON.stringify([environmentId, resourceRef(environmentId, resource), purpose]);

  /**
   * The user asked for the resource (open, play, save, share), which may wake the sandbox. A
   * preview on screen that already holds it lends its URL; `reread` reads it again (retry, or
   * the file may have changed). Without a preview, a URL is made for `purpose`, replacing the
   * one made before for the same resource and purpose.
   */
  const refreshUrl = async (
    environmentId: EnvironmentId,
    resource: PaddockResource,
    purpose: string,
    request: { readonly reread?: boolean; readonly signal?: AbortSignal } = {},
  ): Promise<string> => {
    const reread = request.reread ?? true;
    sandbox.userAction(environmentId);
    const ref = resourceRef(environmentId, resource);
    const mounted = Array.from(mountedKeys.get(JSON.stringify([environmentId, ref])) ?? []);
    const held = mounted.find((key) => AsyncResult.isSuccess(options.registry.get(urlFamily(key))));
    if (held !== undefined && !reread) return settledUrl(urlFamily(held));
    for (const key of mounted) {
      if (reread || !AsyncResult.isSuccess(options.registry.get(urlFamily(key))))
        options.registry.refresh(urlFamily(key));
    }
    const [first] = mounted;
    if (first !== undefined) return settledUrl(urlFamily(first));
    const purposeKey = mintedKey(environmentId, resource, purpose);
    const previous = minted.get(purposeKey);
    if (previous !== undefined && !reread) return previous;
    const url = await save(environmentId, ref, request.signal);
    if (request.signal?.aborted) {
      store.release(url);
      throw request.signal.reason;
    }
    minted.set(purposeKey, url);
    if (previous !== undefined) releaseLater(previous);
    return url;
  };

  /** Lets go of the URL made for `purpose`, once a viewer holding it has had time to close. */
  const releasePurpose = (
    environmentId: EnvironmentId,
    resource: PaddockResource,
    purpose: string,
  ) => {
    const purposeKey = mintedKey(environmentId, resource, purpose);
    const url = minted.get(purposeKey);
    if (url === undefined) return;
    minted.delete(purposeKey);
    releaseLater(url);
  };

  /**
   * A resource's URL for a view that renders outside atoms. Like a mounted atom it never wakes
   * the sandbox; the URL stays valid until `release`, and `signal` gives up waiting.
   */
  const awaitUrl = (
    environmentId: EnvironmentId,
    resource: PaddockResource,
    signal: AbortSignal,
  ): Promise<{ readonly url: string; readonly release: () => void }> => {
    const atom = urlAtom(environmentId, resource);
    const release = options.registry.mount(atom);
    return new Promise((resolve, reject) => {
      const abort = () => {
        release();
        reject(signal.reason);
      };
      if (signal.aborted) return abort();
      signal.addEventListener("abort", abort, { once: true });
      settledUrl(atom).then(
        (url) => {
          signal.removeEventListener("abort", abort);
          if (signal.aborted) return abort();
          resolve({ url, release });
        },
        (cause: unknown) => {
          signal.removeEventListener("abort", abort);
          release();
          reject(cause);
        },
      );
    });
  };

  /** Reads a resource's bytes into the store once, for a save or download the caller releases. */
  const saveResource = (environmentId: EnvironmentId, resource: PaddockResource) => {
    sandbox.userAction(environmentId);
    return save(environmentId, resourceRef(environmentId, resource));
  };

  return { filePath, urlAtom, urlListAtom, refreshUrl, releasePurpose, awaitUrl, saveResource };
}

export type PaddockResourceUrls = ReturnType<typeof createPaddockResourceUrls>;
