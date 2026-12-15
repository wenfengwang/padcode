// @effect-diagnostics globalTimers:off globalDate:off - Unheld files are freed on a timer, outside an Effect runtime.
import { PaddockError, type PaddockClient } from "@paddockai/client";
import type {
  AssetResource,
  EnvironmentId,
  OrchestrationV2TurnItem,
  ThreadId,
} from "@t3tools/contracts";
import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import { MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH, toolOutputImages } from "@t3tools/shared/toolOutput";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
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

const UNHELD_GRACE_MS = 60_000;

export type PaddockFileResource = Extract<
  AssetResource,
  { _tag: "workspace-file" | "media-file" | "draft-workspace-file" }
>;

export type PaddockAttachmentResource = Extract<AssetResource, { _tag: "attachment" }> & {
  readonly threadId: ThreadId;
};

/** A resource whose bytes Paddock holds: an agent's sandbox file, or a session input's attachment. */
export type PaddockResource = PaddockFileResource | PaddockAttachmentResource;

export function isPaddockFileResource(resource: AssetResource): resource is PaddockFileResource {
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

/** An attachment is read through the session that shows it; a sandbox file needs its agent. */
export function canReadPaddockResource(
  resource: PaddockResource,
  canReadAgentFiles: boolean,
): boolean {
  return canReadAgentFiles || !isPaddockFileResource(resource);
}

type ToolOutputImageUrl = {
  readonly index: number;
  readonly url: string;
  readonly mimeType: string;
};

const toolImageUrls = new WeakMap<OrchestrationV2TurnItem, ReadonlyArray<ToolOutputImageUrl>>();

export function toolOutputImageUrls(
  item: OrchestrationV2TurnItem,
): ReadonlyArray<ToolOutputImageUrl> {
  if (item.type !== "dynamic_tool") return [];
  const known = toolImageUrls.get(item);
  if (known !== undefined) return known;
  const urls = toolOutputImages(item.output).flatMap((image, index) =>
    image.data === undefined || image.data.length > MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH
      ? []
      : [
          {
            index,
            url: `data:${image.mimeType};base64,${image.data}`,
            mimeType: image.mimeType,
          },
        ],
  );
  toolImageUrls.set(item, urls);
  return urls;
}

export class PaddockResourceError extends Schema.TaggedError<PaddockResourceError>()(
  "PaddockResourceError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export const isPaddockResourceError = Schema.is(PaddockResourceError);

export interface PaddockResourceUrl {
  readonly url: string;
  readonly readAt: number;
}

/** A URL its holder must `release`; releasing twice is harmless. */
export interface PaddockResourceLease {
  readonly url: string;
  readonly release: () => void;
}

export interface PaddockResourceFile {
  readonly name: string;
  readonly mimeType: string;
}

/** Bytes a store holds and the URL it serves them from, until `free`. */
export interface PaddockStoredFile {
  readonly url: string;
  readonly free: () => void;
}

/**
 * Where a platform keeps a resource's bytes. `write` holds one read; `keep` holds an attachment
 * across reads (and, where the platform can, across restarts) under `key`, and `kept` finds it.
 */
export interface PaddockResourceStore {
  readonly write: (
    file: PaddockResourceFile,
    chunks: AsyncIterable<Uint8Array>,
  ) => Promise<PaddockStoredFile>;
  readonly kept: (key: string) => Promise<PaddockStoredFile | null>;
  readonly keep: (
    key: string,
    file: PaddockResourceFile,
    chunks: AsyncIterable<Uint8Array>,
  ) => Promise<PaddockStoredFile>;
  readonly forget: (key: string) => Promise<void>;
}

/** When reads may run in an agent's sandbox. */
export type PaddockResourceGate = Pick<
  PaddockSandboxActivity,
  "isAwake" | "onAwake" | "userAction" | "reportFailure" | "wakeFailure"
>;

/** A gate for a viewer who opened the page to see it, such as a guest: reads run at once. */
export const OPEN_RESOURCE_GATE: PaddockResourceGate = {
  isAwake: async () => true,
  onAwake: () => () => {},
  userAction: () => {},
  reportFailure: () => false,
  wakeFailure: () => null,
};

const isTooLarge = Schema.is(AgentFileTooLargeError);

type ResourceRef =
  | { readonly kind: "file"; readonly path: string }
  | {
      readonly kind: "attachment";
      readonly sessionId: string;
      readonly messageId: string;
      readonly name: string;
    };

interface ReadSpec {
  readonly environmentId: EnvironmentId;
  readonly ref: ResourceRef;
  readonly mimeType?: string | undefined;
}

type EntryState =
  | { readonly _tag: "checking" }
  | { readonly _tag: "waiting" }
  | { readonly _tag: "reading" }
  | { readonly _tag: "ready"; readonly file: PaddockStoredFile; readonly readAt: number }
  | { readonly _tag: "failed"; readonly error: PaddockResourceError };

interface Entry {
  readonly key: string;
  readonly spec: ReadSpec;
  state: EntryState;
  holders: number;
  generation: number;
  readonly listeners: Set<() => void>;
  stop: (() => void) | null;
  freeTimer: ReturnType<typeof setTimeout> | null;
  readonly retired: PaddockStoredFile[];
  wake: boolean;
}

class StoppedError extends Schema.TaggedError<StoppedError>()("StoppedError", {}) {}
const isStopped = Schema.is(StoppedError);

function extensionMimeType(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : (hostPreviewMimeTypeFromExtension(name.slice(dot)) ?? "");
}

function specFile({ ref, mimeType }: ReadSpec): PaddockResourceFile {
  const name = ref.kind === "attachment" ? ref.name : ref.path.slice(ref.path.lastIndexOf("/") + 1);
  return { name, mimeType: extensionMimeType(name) || mimeType || "" };
}

const isKeptImage = (spec: ReadSpec) =>
  spec.ref.kind === "attachment" && specFile(spec).mimeType.startsWith("image/");

/**
 * Paddock resources as URLs for one client. A view waits for the sandbox and never wakes it; a kept
 * image attachment shows without it. `open` is the user's action and wakes it; `retry` restarts a
 * failed or waiting read. A read is freed a grace period after its last holder lets go.
 */
export function createPaddockResourceUrls(options: {
  readonly paddock: () => PaddockClient;
  readonly gate: PaddockResourceGate;
  readonly sessionCwd: (
    environmentId: EnvironmentId,
    sessionId: string,
  ) => string | null | undefined;
  readonly store: PaddockResourceStore;
  readonly maxBytes: number;
  readonly m: M;
}) {
  const { gate, store } = options;
  const entries = new Map<string, Entry>();
  let leaseCount = 0;

  const filePath = (environmentId: EnvironmentId, resource: PaddockFileResource): string => {
    if (resource._tag === "draft-workspace-file")
      return agentSandboxPath(resource.cwd, resource.path);
    if (resource.path.startsWith("/")) return resource.path;
    const cwd = options.sessionCwd(environmentId, paddockSessionIdOf(resource.threadId));
    return agentSandboxPath(agentFolderPath(cwd), resource.path);
  };

  const readSpec = (environmentId: EnvironmentId, resource: PaddockResource): ReadSpec =>
    resource._tag === "attachment"
      ? {
          environmentId,
          ref: {
            kind: "attachment",
            sessionId: paddockSessionIdOf(resource.threadId),
            messageId: paddockAttachmentMessageId(resource.attachmentId),
            name: resource.fileName ?? "",
          },
          mimeType: resource.mimeType,
        }
      : { environmentId, ref: { kind: "file", path: filePath(environmentId, resource) } };
  const specs = new Map<string, ReadSpec>();

  const sharedKey = (spec: ReadSpec, revision: string | null) =>
    JSON.stringify(
      spec.ref.kind === "attachment"
        ? [spec.environmentId, spec.ref]
        : [spec.environmentId, spec.ref, revision],
    );

  const describe = (environmentId: EnvironmentId, cause: unknown): string => {
    if (gate.reportFailure(environmentId, cause)) {
      const failure = gate.wakeFailure(environmentId);
      if (failure !== null)
        return sandboxWakeFailureText(failure, failure.retryAt <= Date.now(), options.m);
    }
    if (isTooLarge(cause)) return options.m(msg("This file is too large to open."));
    if (PaddockError.is(cause) && cause.status === 404)
      return options.m(msg("This file is no longer there."));
    if (PaddockError.is(cause) && cause.status === 403)
      return options.m(msg("You don't have access to this file."));
    return options.m(msg("The file could not be loaded. Try again."));
  };

  const notify = (entry: Entry) => {
    for (const listener of Array.from(entry.listeners)) listener();
  };

  const setState = (entry: Entry, state: EntryState) => {
    entry.state = state;
    notify(entry);
  };

  const untilAwake = (entry: Entry) =>
    new Promise<void>((resolve, reject) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        stopListening();
        entry.stop = null;
        resolve();
      };
      const check = () =>
        gate.isAwake(entry.spec.environmentId).then(
          (awake) => {
            if (awake) finish();
          },
          () => undefined,
        );
      const stopListening = gate.onAwake(entry.spec.environmentId, () => void check());
      entry.stop = () => {
        if (done) return;
        done = true;
        stopListening();
        reject(new StoppedError());
      };
      void check();
    });

  const readChunks = (spec: ReadSpec, signal: AbortSignal) => {
    const request = { signal };
    const { ref, environmentId } = spec;
    return agentFileChunks(
      (range) =>
        ref.kind === "file"
          ? options.paddock().agent(environmentId).files.read(ref.path, { range }, request)
          : options
              .paddock()
              .session(ref.sessionId)
              .readAttachment(ref.messageId, ref.name, { range }, request),
      { maxBytes: options.maxBytes },
    );
  };

  const wakeIfAsked = (entry: Entry) => {
    if (!entry.wake) return false;
    entry.wake = false;
    gate.userAction(entry.spec.environmentId);
    return true;
  };

  const load = async (entry: Entry) => {
    const generation = ++entry.generation;
    const current = () => entry.generation === generation && entries.get(entry.key) === entry;
    const { spec } = entry;
    const keep = isKeptImage(spec);
    if (entry.state._tag !== "checking") setState(entry, { _tag: "checking" });
    try {
      if (spec.ref.kind === "attachment") {
        const kept = await store.kept(entry.key);
        if (kept !== null) {
          if (!current()) return kept.free();
          entry.wake = false;
          setState(entry, { _tag: "ready", file: kept, readAt: Date.now() });
          return;
        }
      }
      if (!current()) return;
      if (!wakeIfAsked(entry) && !(await gate.isAwake(spec.environmentId).catch(() => false))) {
        if (!current()) return;
        setState(entry, { _tag: "waiting" });
        wakeIfAsked(entry);
        await untilAwake(entry);
      }
      if (!current()) return;
      const reading = new AbortController();
      entry.stop = () => reading.abort(new StoppedError());
      setState(entry, { _tag: "reading" });
      const chunks = readChunks(spec, reading.signal);
      const file = keep
        ? await store.keep(entry.key, specFile(spec), chunks)
        : await store.write(specFile(spec), chunks);
      entry.stop = null;
      if (current()) setState(entry, { _tag: "ready", file, readAt: Date.now() });
      else file.free();
    } catch (cause) {
      entry.stop = null;
      if (isStopped(cause) || !current()) return;
      setState(entry, {
        _tag: "failed",
        error: new PaddockResourceError({
          message: describe(spec.environmentId, cause),
          cause,
        }),
      });
    }
  };

  const drop = (entry: Entry) => {
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
    entry.generation += 1;
    entry.stop?.();
    entry.stop = null;
    if (entry.state._tag === "ready") entry.state.file.free();
    for (const file of entry.retired.splice(0)) file.free();
  };

  const acquire = (key: string, spec: ReadSpec, wake: boolean): Entry => {
    let entry = entries.get(key);
    if (entry === undefined) {
      entry = {
        key,
        spec,
        state: { _tag: "checking" },
        holders: 0,
        generation: 0,
        listeners: new Set(),
        stop: null,
        freeTimer: null,
        retired: [],
        wake,
      };
      entries.set(key, entry);
      void load(entry);
    } else if (entry.state._tag !== "ready") {
      entry.wake ||= wake;
      if (entry.state._tag === "failed") void load(entry);
      else if (entry.state._tag === "waiting") wakeIfAsked(entry);
    }
    if (entry.freeTimer !== null) {
      clearTimeout(entry.freeTimer);
      entry.freeTimer = null;
    }
    entry.holders += 1;
    return entry;
  };

  const releaseEntry = (entry: Entry) => {
    entry.holders -= 1;
    if (entry.holders > 0) return;
    if (entry.state._tag !== "ready") {
      drop(entry);
      return;
    }
    entry.freeTimer = setTimeout(() => {
      entry.freeTimer = null;
      if (entry.holders === 0) drop(entry);
    }, UNHELD_GRACE_MS);
  };

  const viewResult = (
    entry: Entry,
  ): AsyncResult.AsyncResult<PaddockResourceUrl, PaddockResourceError> => {
    switch (entry.state._tag) {
      case "waiting":
        return AsyncResult.initial(false);
      case "checking":
      case "reading":
        return AsyncResult.initial(true);
      case "ready":
        return AsyncResult.success({ url: entry.state.file.url, readAt: entry.state.readAt });
      case "failed":
        return AsyncResult.fail(entry.state.error);
    }
  };

  const viewFamily = Atom.family((key: string) => {
    const [environmentId, ref] = JSON.parse(key) as [EnvironmentId, ResourceRef, string | null];
    return Atom.make((get): AsyncResult.AsyncResult<PaddockResourceUrl, PaddockResourceError> => {
      const entry = acquire(key, specs.get(key) ?? { environmentId, ref }, false);
      const sync = () => get.setSelf(viewResult(entry));
      entry.listeners.add(sync);
      get.addFinalizer(() => {
        entry.listeners.delete(sync);
        releaseEntry(entry);
      });
      return viewResult(entry);
    }).pipe(Atom.withLabel(`paddock-resource:${key}`));
  });

  /** The resource as rendered: its URL while the atom is mounted, read without waking the sandbox. */
  const view = (
    environmentId: EnvironmentId,
    resource: PaddockResource,
    revision?: string | null,
  ) => {
    const spec = readSpec(environmentId, resource);
    const key = sharedKey(spec, revision ?? null);
    specs.set(key, spec);
    return viewFamily(key);
  };

  const viewsFamily = Atom.family((key: string) =>
    Atom.make((get) =>
      (JSON.parse(key) as string[]).map((member) => {
        const result = get(viewFamily(member));
        return AsyncResult.isSuccess(result) ? result.value.url : null;
      }),
    ).pipe(Atom.withLabel(`paddock-resources:${key}`)),
  );

  /** Several views, in order; null for one not read yet. */
  const views = (environmentId: EnvironmentId, resources: ReadonlyArray<PaddockResource>) =>
    viewsFamily(
      JSON.stringify(
        resources.map((resource) => {
          const spec = readSpec(environmentId, resource);
          const key = sharedKey(spec, null);
          specs.set(key, spec);
          return key;
        }),
      ),
    );

  /**
   * The resource for its caller to hold until `release`. With `wake` (the default) this is the
   * user's action; without it, it waits for the sandbox like a view and shares the view's read.
   */
  const open = (
    environmentId: EnvironmentId,
    resource: PaddockResource,
    request: { readonly signal?: AbortSignal; readonly wake?: boolean } = {},
  ): Promise<PaddockResourceLease> => {
    const wake = request.wake ?? true;
    const spec = readSpec(environmentId, resource);
    const key =
      wake && spec.ref.kind === "file"
        ? JSON.stringify(["lease", (leaseCount += 1)])
        : sharedKey(spec, null);
    const { signal } = request;
    if (signal?.aborted) return Promise.reject(signal.reason);
    const entry = acquire(key, spec, wake);
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        settled = true;
        entry.listeners.delete(settle);
        signal?.removeEventListener("abort", abort);
      };
      function settle() {
        if (settled) return;
        if (entry.state._tag === "ready") {
          const { url } = entry.state.file;
          cleanup();
          let held = true;
          resolve({
            url,
            release: () => {
              if (!held) return;
              held = false;
              releaseEntry(entry);
            },
          });
        } else if (entry.state._tag === "failed") {
          const { error } = entry.state;
          cleanup();
          releaseEntry(entry);
          reject(error);
        }
      }
      function abort() {
        if (settled) return;
        cleanup();
        releaseEntry(entry);
        reject(signal?.reason);
      }
      entry.listeners.add(settle);
      signal?.addEventListener("abort", abort, { once: true });
      settle();
    });
  };

  /**
   * Reads again: a failed read starts over, and `evict` also replaces a ready one (its old URL
   * stays valid for its holders). With `wake` (the default) this is the user's action.
   */
  const retry = async (
    environmentId: EnvironmentId,
    resource: PaddockResource,
    request: {
      readonly revision?: string | null;
      readonly evict?: boolean;
      readonly wake?: boolean;
    } = {},
  ) => {
    const wake = request.wake ?? true;
    const key = sharedKey(readSpec(environmentId, resource), request.revision ?? null);
    if (request.evict) await store.forget(key);
    const entry = entries.get(key);
    if (entry === undefined) return;
    if (entry.state._tag === "ready") {
      if (!request.evict) return;
      entry.retired.push(entry.state.file);
      entry.wake = wake;
      void load(entry);
      return;
    }
    entry.wake ||= wake;
    if (entry.state._tag === "failed") void load(entry);
    else if (entry.state._tag === "waiting") wakeIfAsked(entry);
  };

  return { filePath, view, views, open, retry };
}

export type PaddockResourceUrls = ReturnType<typeof createPaddockResourceUrls>;

/**
 * Holds at most one lease for a component: opening again stops the last request and lets go of
 * its lease, and `dispose` (the component going away) does both.
 */
export function createPaddockResourceOpener(resources: Pick<PaddockResourceUrls, "open">) {
  let current: { readonly abort: AbortController; lease: PaddockResourceLease | null } | null =
    null;
  const dispose = () => {
    current?.abort.abort(new StoppedError());
    current?.lease?.release();
    current = null;
  };
  const open = async (
    environmentId: EnvironmentId,
    resource: PaddockResource,
  ): Promise<string | null> => {
    dispose();
    const slot = { abort: new AbortController(), lease: null as PaddockResourceLease | null };
    current = slot;
    try {
      const lease = await resources.open(environmentId, resource, { signal: slot.abort.signal });
      if (current !== slot) {
        lease.release();
        return null;
      }
      slot.lease = lease;
      return lease.url;
    } catch (cause) {
      if (current !== slot) return null;
      current = null;
      throw cause;
    }
  };
  return { open, dispose };
}
