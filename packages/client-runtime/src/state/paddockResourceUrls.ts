// @effect-diagnostics globalTimers:off globalDate:off - Unheld files are freed on a timer, outside an Effect runtime.
import { PaddockError, type PaddockClient } from "@paddockai/client";
import {
  type AssetResource,
  type EnvironmentId,
  isProviderSendTurnSupportedImageMimeType,
  SOURCE_CONTROL_MEDIA_ASSET,
  type ThreadId,
} from "@t3tools/contracts";
import { effectiveMediaType } from "@t3tools/shared/filePreview";
import {
  isNetworkPath,
  isWindowsAbsolutePath,
  stripSlashPrefixedWindowsDrive,
} from "@t3tools/shared/path";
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
import type { AgentScope, AgentScopeAtom } from "../agents/directory.ts";
import { agentSandboxLabel } from "../agents/sandboxStatus.ts";
import type { PaddockSandboxActivity } from "./paddockSandbox.ts";

const UNHELD_GRACE_MS = 60_000;
const RENEW_BEFORE_EXPIRY_MS = 5 * 60_000;
const MIN_SIGNED_HOLD_MS = 60_000;
const RENEW_RETRY_MS = 30_000;
const MAX_TIMER_MS = 2 ** 31 - 1;

export type PaddockFileResource = Extract<
  AssetResource,
  { _tag: "workspace-file" | "media-file" | "draft-workspace-file" }
>;

export type PaddockAttachmentResource = Extract<AssetResource, { _tag: "attachment" }> & {
  readonly threadId: ThreadId;
  readonly mimeType: string;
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

/** Media a pull request or issue body points at on GitHub. */
export type GitHubMediaResource = Extract<
  AssetResource,
  { _tag: typeof SOURCE_CONTROL_MEDIA_ASSET }
>;

export function isGitHubMediaResource(resource: AssetResource): resource is GitHubMediaResource {
  return resource._tag === SOURCE_CONTROL_MEDIA_ASSET;
}

/** A resource this table turns into a URL. */
export type ResolvableResource = PaddockResource | GitHubMediaResource;

export function isPaddockResource(resource: AssetResource): resource is PaddockResource {
  return (
    isPaddockFileResource(resource) ||
    (resource._tag === "attachment" &&
      resource.threadId !== undefined &&
      resource.mimeType !== undefined)
  );
}

export function isResolvableResource(resource: AssetResource): resource is ResolvableResource {
  return isPaddockResource(resource) || isGitHubMediaResource(resource);
}

/** An attachment is read through the session that shows it; a sandbox file needs its agent. */
export function canReadPaddockResource(
  resource: PaddockResource,
  canReadAgentFiles: boolean,
): boolean {
  return canReadAgentFiles || !isPaddockFileResource(resource);
}

export class PaddockResourceError extends Schema.TaggedError<PaddockResourceError>()(
  "PaddockResourceError",
  { message: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {}

export const isPaddockResourceError = Schema.is(PaddockResourceError);

export interface PaddockResourceUrl {
  readonly url: string;
  readonly fileRevision?: string;
  readonly readAt: number;
  /** When a signed URL stops working; the table signs a new one before then. */
  readonly expiresAt?: number;
}

/** A URL the Padcode API signed; it reads without credentials until `expiresAt` (RFC 3339). */
export interface SignedResourceUrl {
  readonly url: string;
  readonly expiresAt: string;
}

/**
 * The Padcode API's signing: a URL that reads one agent file, and a URL that fetches GitHub media
 * with the user's GitHub connection.
 */
export interface PaddockResourceSigner {
  readonly file: (
    agentId: string,
    request: { readonly path: string },
  ) => Promise<SignedResourceUrl>;
  readonly gitHubMedia: (request: {
    readonly url: string;
    readonly repository?: string;
  }) => Promise<SignedResourceUrl>;
}

/**
 * An element that loads an agent file by itself (a page, media that seeks, long text read as it
 * arrives) asks for a signed URL, which reads that one file.
 */
export interface PaddockSigning {
  readonly signed: true;
}

/** An agent file an element loads by itself, in ranges, from a signed URL. */
export const STREAMED: PaddockSigning = { signed: true };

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
  readonly fileRevision?: string;
  readonly free: () => void;
}

/** A revalidation reads into the active file's entry rather than allocating one per revision. */
export type PaddockViewRevision = string | null | { readonly revalidate: string | null };

/**
 * Where a platform keeps a resource's bytes. `write` holds one read; `keep` holds an attachment
 * across reads (and, where the platform can, across restarts) under `key`, replacing what it held
 * there, and `kept` finds it.
 */
export interface PaddockResourceStore {
  readonly write: (
    file: PaddockResourceFile,
    chunks: AsyncIterable<Uint8Array>,
    /** On a revalidation, return this file again if its bytes match. Null on the first read. */
    previous?: PaddockStoredFile | null,
  ) => Promise<PaddockStoredFile>;
  readonly kept: (key: string) => Promise<PaddockStoredFile | null>;
  readonly keep: (
    key: string,
    file: PaddockResourceFile,
    chunks: AsyncIterable<Uint8Array>,
  ) => Promise<PaddockStoredFile>;
}

/** When reads may run in an agent's sandbox. */
export type PaddockResourceGate = Pick<
  PaddockSandboxActivity,
  "isAwake" | "onAwake" | "userAction" | "reportFailure" | "status"
>;

/** A gate for a viewer who opened the page to see it, such as a guest: reads run at once. */
export const OPEN_RESOURCE_GATE: PaddockResourceGate = {
  isAwake: async () => true,
  onAwake: () => () => {},
  userAction: () => {},
  reportFailure: () => false,
  status: () => ({ state: "awake" }),
};

const isTooLarge = Schema.is(AgentFileTooLargeError);

type ByteRef =
  | { readonly kind: "file"; readonly path: string }
  | {
      readonly kind: "attachment";
      readonly sessionId: string;
      readonly messageId: string;
      readonly name: string;
    };

type SignedRef =
  | { readonly kind: "signed-file"; readonly path: string }
  | { readonly kind: "github-media"; readonly url: string; readonly repository: string | null };

type ResourceRef = ByteRef | SignedRef;

const isSigned = (ref: ResourceRef): ref is SignedRef =>
  ref.kind === "signed-file" || ref.kind === "github-media";

interface ReadSpec {
  readonly environmentId: EnvironmentId;
  readonly ref: ResourceRef;
  readonly mimeType?: string | undefined;
}

type ByteSpec = ReadSpec & { readonly ref: ByteRef };

interface HeldFile {
  readonly file: PaddockStoredFile;
  leases: number;
  freed: boolean;
}

type EntryState =
  | { readonly _tag: "checking" }
  | { readonly _tag: "waiting" }
  | { readonly _tag: "reading" }
  | {
      readonly _tag: "ready";
      readonly held: HeldFile;
      readonly readAt: number;
      readonly expiresAt?: number;
    }
  | { readonly _tag: "failed"; readonly error: PaddockResourceError };

interface Entry {
  readonly key: string;
  readonly storeKey: string;
  readonly stopAccess: () => void;
  readonly spec: ReadSpec;
  readonly renews: boolean;
  revalidate: string | null | undefined;
  state: EntryState;
  holders: number;
  generation: number;
  readonly listeners: Set<() => void>;
  stop: (() => void) | null;
  freeTimer: ReturnType<typeof setTimeout> | null;
  renewTimer: ReturnType<typeof setTimeout> | null;
}

class StoppedError extends Schema.TaggedError<StoppedError>()("StoppedError", {}) {}
const isStopped = Schema.is(StoppedError);

// A redirect removing a dot segment can drop Authorization. Leave invalid paths for the SDK to reject.
function fileReadPath(path: string): string {
  if (path.includes("//") || path.endsWith("/")) return path;
  const clean = path.replace(/(^|\/)(?:\.\/)+/g, "$1");
  return isNetworkPath(clean) || isWindowsAbsolutePath(stripSlashPrefixedWindowsDrive(clean))
    ? path
    : clean;
}

function specFile({ ref, mimeType }: ByteSpec): PaddockResourceFile {
  const name = ref.kind === "attachment" ? ref.name : ref.path.slice(ref.path.lastIndexOf("/") + 1);
  return { name, mimeType: effectiveMediaType(name, mimeType ?? "") };
}

const isKeptImage = (spec: ByteSpec) =>
  spec.ref.kind === "attachment" &&
  isProviderSendTurnSupportedImageMimeType(specFile(spec).mimeType);

const SIGNED_URL_HOLDS_NOTHING = () => {};

/**
 * Paddock resources as URLs, one entry per attachment, GitHub media or sandbox file revision. An
 * entry never wakes the sandbox: `open` and `retry` act for the user only while their entry waits
 * for it, and `open` of a sandbox file reads afresh. `retry` reads an entry again. A stored file
 * is freed once its entry no longer shows it and no lease holds it.
 */
export function createPaddockResourceUrls(options: {
  readonly paddock: () => PaddockClient;
  readonly access?: {
    readonly agentScopeAtom: AgentScopeAtom;
    readonly registry: AtomRegistry.AtomRegistry;
  };
  readonly gate: PaddockResourceGate;
  /**
   * Makes an agent file asked for with `signing`, and GitHub media, an entry of a signed URL that
   * frees nothing and is signed again before it expires. Without it (a guest's page) such a file
   * reads its bytes and GitHub media fails.
   */
  readonly signer?: PaddockResourceSigner;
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
    if (resource.path.startsWith("/")) return fileReadPath(resource.path);
    const cwd =
      resource._tag === "draft-workspace-file"
        ? resource.cwd
        : agentFolderPath(options.sessionCwd(environmentId, paddockSessionIdOf(resource.threadId)));
    return fileReadPath(agentSandboxPath(cwd, resource.path));
  };

  const readSpec = (
    environmentId: EnvironmentId,
    resource: ResolvableResource,
    signing?: PaddockSigning,
  ): ReadSpec => {
    if (isGitHubMediaResource(resource))
      return {
        environmentId,
        ref: { kind: "github-media", url: resource.url, repository: resource.repository ?? null },
      };
    if (resource._tag === "attachment")
      return {
        environmentId,
        ref: {
          kind: "attachment",
          sessionId: paddockSessionIdOf(resource.threadId),
          messageId: paddockAttachmentMessageId(resource.attachmentId),
          name: resource.fileName ?? "",
        },
        mimeType: resource.mimeType,
      };
    const path = filePath(environmentId, resource);
    return signing !== undefined && options.signer !== undefined
      ? { environmentId, ref: { kind: "signed-file", path } }
      : { environmentId, ref: { kind: "file", path } };
  };

  const sharedKey = (spec: ReadSpec, revision: PaddockViewRevision) => {
    if (spec.ref.kind === "attachment" || spec.ref.kind === "github-media")
      return JSON.stringify([spec.environmentId, spec.ref]);
    if (spec.ref.kind === "file" && revision !== null && typeof revision === "object")
      return JSON.stringify([spec.environmentId, spec.ref]);
    return JSON.stringify([spec.environmentId, spec.ref, revision]);
  };

  const describe = (environmentId: EnvironmentId, cause: unknown): string => {
    if (gate.reportFailure(environmentId, cause)) {
      return agentSandboxLabel(gate.status(environmentId), options.m).text;
    }
    if (isTooLarge(cause)) return options.m(msg("This file is too large to open."));
    if (PaddockError.is(cause) && cause.status === 404)
      return options.m(msg("This file is no longer there."));
    if (PaddockError.is(cause) && cause.status === 403)
      return options.m(msg("You don't have access to this file."));
    return options.m(msg("The file could not be loaded. Try again."));
  };

  const shows = (entry: Entry, held: HeldFile) =>
    entries.get(entry.key) === entry && entry.state._tag === "ready" && entry.state.held === held;

  const letGo = (entry: Entry, held: HeldFile) => {
    if (held.freed || held.leases > 0 || shows(entry, held)) return;
    held.freed = true;
    held.file.free();
  };

  const setState = (entry: Entry, state: EntryState) => {
    const before = entry.state;
    entry.state = state;
    if (before._tag === "ready") letGo(entry, before.held);
    for (const listener of Array.from(entry.listeners)) listener();
  };

  const show = (entry: Entry, file: PaddockStoredFile, expiresAt?: number) =>
    setState(entry, {
      _tag: "ready",
      held: { file, leases: 0, freed: false },
      readAt: Date.now(),
      ...(expiresAt === undefined ? {} : { expiresAt }),
    });

  const fail = (entry: Entry, cause: unknown) =>
    setState(entry, {
      _tag: "failed",
      error: new PaddockResourceError({
        message: describe(entry.spec.environmentId, cause),
        cause,
      }),
    });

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

  const awake = async (entry: Entry, current: () => boolean, quietly: boolean) => {
    if (await gate.isAwake(entry.spec.environmentId).catch(() => false)) return;
    if (!current()) throw new StoppedError();
    if (!quietly) setState(entry, { _tag: "waiting" });
    await untilAwake(entry);
  };

  const begin = (entry: Entry, quietly: boolean) => {
    entry.stop?.();
    entry.stop = null;
    const generation = ++entry.generation;
    if (!quietly && entry.state._tag !== "checking") setState(entry, { _tag: "checking" });
    return () => entry.generation === generation && entries.get(entry.key) === entry;
  };

  const readChunks = (spec: ByteSpec, signal: AbortSignal) => {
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

  const loadBytes = async (entry: Entry, ref: ByteRef, fresh: boolean) => {
    const previous =
      entry.revalidate === undefined
        ? undefined
        : entry.state._tag === "ready"
          ? entry.state.held.file
          : null;
    const current = begin(entry, Boolean(previous));
    try {
      if (ref.kind === "attachment" && !fresh) {
        const kept = await store.kept(entry.storeKey);
        if (kept !== null) {
          if (current()) show(entry, kept);
          else kept.free();
          return;
        }
        if (!current()) return;
      }
      await awake(entry, current, Boolean(previous));
      if (!current()) return;
      const spec = { ...entry.spec, ref };
      const reading = new AbortController();
      entry.stop = () => reading.abort(new StoppedError());
      if (!previous) setState(entry, { _tag: "reading" });
      const chunks = readChunks(spec, reading.signal);
      const file = isKeptImage(spec)
        ? await store.keep(entry.storeKey, specFile(spec), chunks)
        : await store.write(specFile(spec), chunks, previous);
      if (!current()) {
        if (file !== previous) file.free();
        return;
      }
      entry.stop = null;
      if (file !== previous) show(entry, file);
    } catch (cause) {
      if (isStopped(cause) || !current()) return;
      entry.stop = null;
      fail(entry, cause);
    }
  };

  const sign = (environmentId: EnvironmentId, ref: SignedRef) => {
    const { signer } = options;
    if (signer === undefined) return Promise.reject(new Error("This client signs no URLs"));
    if (ref.kind === "github-media")
      return signer.gitHubMedia(
        ref.repository === null ? { url: ref.url } : { url: ref.url, repository: ref.repository },
      );
    return signer.file(environmentId, { path: ref.path });
  };

  const renewAt = (entry: Entry, ref: SignedRef, at: number, attempt: number) => {
    if (!entry.renews) return;
    entry.renewTimer = setTimeout(
      () => {
        entry.renewTimer = null;
        void loadSigned(entry, ref, attempt);
      },
      Math.min(MAX_TIMER_MS, Math.max(0, at - Date.now())),
    );
  };

  const loadSigned = async (entry: Entry, ref: SignedRef, renewal: number | null) => {
    const renewing = renewal !== null;
    const current = begin(entry, renewing);
    if (entry.renewTimer !== null) clearTimeout(entry.renewTimer);
    entry.renewTimer = null;
    try {
      if (ref.kind === "signed-file") await awake(entry, current, renewing);
      if (!current()) return;
      if (!renewing) setState(entry, { _tag: "reading" });
      const signed = await sign(entry.spec.environmentId, ref);
      if (!current()) return;
      const expiresAt = Date.parse(signed.expiresAt);
      if (!Number.isFinite(expiresAt)) throw new Error("The signed URL names no expiry");
      show(entry, { url: signed.url, free: SIGNED_URL_HOLDS_NOTHING }, expiresAt);
      renewAt(
        entry,
        ref,
        Math.max(Date.now() + MIN_SIGNED_HOLD_MS, expiresAt - RENEW_BEFORE_EXPIRY_MS),
        0,
      );
    } catch (cause) {
      if (isStopped(cause) || !current()) return;
      entry.stop = null;
      const { state } = entry;
      if (renewal !== null && state._tag === "ready" && (state.expiresAt ?? 0) > Date.now())
        return renewAt(
          entry,
          ref,
          Math.min(
            state.expiresAt ?? 0,
            Date.now() + Math.min(RENEW_BEFORE_EXPIRY_MS, RENEW_RETRY_MS * 2 ** renewal),
          ),
          renewal + 1,
        );
      fail(entry, cause);
    }
  };

  const load = (entry: Entry, fresh: boolean) => {
    const { ref } = entry.spec;
    return isSigned(ref) ? loadSigned(entry, ref, null) : loadBytes(entry, ref, fresh);
  };

  const drop = (entry: Entry) => {
    if (entries.get(entry.key) === entry) entries.delete(entry.key);
    entry.stopAccess();
    if (entry.freeTimer !== null) clearTimeout(entry.freeTimer);
    entry.generation += 1;
    entry.stop?.();
    entry.stop = null;
    if (entry.renewTimer !== null) clearTimeout(entry.renewTimer);
    entry.renewTimer = null;
    if (entry.state._tag === "ready") letGo(entry, entry.state.held);
  };

  const accessFor = (
    registry: AtomRegistry.AtomRegistry,
    spec: ReadSpec,
  ): AgentScope | null | undefined => {
    if (options.access === undefined || spec.ref.kind === "github-media") return undefined;
    const scope = registry.get(options.access.agentScopeAtom(spec.environmentId));
    if (scope === null || scope.signal.aborted) return null;
    if (spec.ref.kind === "attachment" && !scope.sessions.has(spec.ref.sessionId)) return null;
    return scope;
  };

  const acquire = (
    key: string,
    spec: ReadSpec,
    renews: boolean,
    scope: AgentScope | undefined,
    revalidate?: string | null,
  ): Entry => {
    let entry = entries.get(key);
    if (entry === undefined) {
      const revoke = () => {
        if (entry === undefined) return;
        drop(entry);
        fail(entry, new StoppedError());
      };
      entry = {
        key,
        storeKey: scope === undefined ? key : JSON.stringify([scope.userId, key]),
        stopAccess: () => scope?.signal.removeEventListener("abort", revoke),
        spec,
        renews,
        revalidate,
        state: { _tag: "checking" },
        holders: 0,
        generation: 0,
        listeners: new Set(),
        stop: null,
        freeTimer: null,
        renewTimer: null,
      };
      scope?.signal.addEventListener("abort", revoke, { once: true });
      entries.set(key, entry);
      void load(entry, false);
    } else if (entry.state._tag === "failed" || entry.revalidate !== revalidate) {
      entry.revalidate = revalidate;
      void load(entry, false);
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
    if (entry.state._tag !== "ready" || entry.revalidate !== undefined) {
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
        return AsyncResult.success({
          url: entry.state.held.file.url,
          ...(entry.state.held.file.fileRevision !== undefined
            ? { fileRevision: entry.state.held.file.fileRevision }
            : {}),
          readAt: entry.state.readAt,
          ...(entry.state.expiresAt === undefined ? {} : { expiresAt: entry.state.expiresAt }),
        });
      case "failed":
        return AsyncResult.fail(entry.state.error);
    }
  };

  const viewFamily = Atom.family((member: string) => {
    const [key, spec, revalidate] = JSON.parse(member) as [string, ReadSpec, (string | null)?];
    return Atom.make((get): AsyncResult.AsyncResult<PaddockResourceUrl, PaddockResourceError> => {
      if (options.access !== undefined && spec.ref.kind !== "github-media")
        get(options.access.agentScopeAtom(spec.environmentId));
      const scope = accessFor(get.registry, spec);
      if (scope === null) return AsyncResult.initial();
      const entry = acquire(key, spec, true, scope, revalidate);
      const sync = () => get.setSelf(viewResult(entry));
      entry.listeners.add(sync);
      get.addFinalizer(() => {
        entry.listeners.delete(sync);
        releaseEntry(entry);
      });
      return viewResult(entry);
    }).pipe(Atom.withLabel(`paddock-resource:${key}`));
  });

  const viewMember = (spec: ReadSpec, revision: PaddockViewRevision) => {
    const key = sharedKey(spec, revision);
    return spec.ref.kind === "file" && revision !== null && typeof revision === "object"
      ? JSON.stringify([key, spec, revision.revalidate])
      : JSON.stringify([key, spec]);
  };

  /** The resource as rendered: its URL while the atom is mounted, read without waking the sandbox. */
  const view = (
    environmentId: EnvironmentId,
    resource: ResolvableResource,
    revision?: PaddockViewRevision,
    signing?: PaddockSigning,
  ) => viewFamily(viewMember(readSpec(environmentId, resource, signing), revision ?? null));

  const viewsFamily = Atom.family((key: string) =>
    Atom.make((get) =>
      (JSON.parse(key) as string[]).map((member) => {
        const result = get(viewFamily(member));
        return AsyncResult.isSuccess(result) ? result.value.url : null;
      }),
    ).pipe(Atom.withLabel(`paddock-resources:${key}`)),
  );

  /** Several attachments' views, in order; null for one not read yet. */
  const views = (
    environmentId: EnvironmentId,
    resources: ReadonlyArray<PaddockAttachmentResource>,
  ) =>
    viewsFamily(
      JSON.stringify(
        resources.map((resource) => viewMember(readSpec(environmentId, resource), null)),
      ),
    );

  const wakeUntilSettled = (entry: Entry) => {
    const check = () => {
      if (entry.state._tag === "waiting") gate.userAction(entry.spec.environmentId);
      else if (entry.state._tag === "ready" || entry.state._tag === "failed")
        entry.listeners.delete(check);
    };
    entry.listeners.add(check);
    check();
  };

  /**
   * The resource for its caller to hold until `release`. With `wake` (the default) this is the
   * user's action: a sandbox file is read afresh, and a shared entry wakes the sandbox only if it
   * waits for it. Without it, it waits like a view of the same `revision` and shares its read.
   */
  const open = (
    environmentId: EnvironmentId,
    resource: ResolvableResource,
    request: {
      readonly signal?: AbortSignal;
      readonly wake?: boolean;
      readonly signing?: PaddockSigning;
      readonly revision?: string | null;
    } = {},
  ): Promise<PaddockResourceLease> => {
    const wake = request.wake ?? true;
    const spec = readSpec(environmentId, resource, request.signing);
    const { signal } = request;
    if (signal?.aborted) return Promise.reject(signal.reason);
    const scope =
      options.access === undefined ? undefined : accessFor(options.access.registry, spec);
    if (scope === null) return Promise.reject(new StoppedError());
    const fresh = wake && (spec.ref.kind === "file" || spec.ref.kind === "signed-file");
    if (fresh) gate.userAction(environmentId);
    const entry = acquire(
      fresh
        ? JSON.stringify(["lease", (leaseCount += 1)])
        : sharedKey(spec, request.revision ?? null),
      spec,
      !fresh,
      scope,
    );
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        settled = true;
        entry.listeners.delete(settle);
        signal?.removeEventListener("abort", abort);
      };
      function settle() {
        if (settled) return;
        const { state } = entry;
        if (state._tag === "ready") {
          cleanup();
          const { held } = state;
          held.leases += 1;
          let holding = true;
          resolve({
            url: held.file.url,
            release: () => {
              if (!holding) return;
              holding = false;
              held.leases -= 1;
              letGo(entry, held);
              releaseEntry(entry);
            },
          });
        } else if (state._tag === "failed") {
          cleanup();
          releaseEntry(entry);
          reject(state.error);
        } else if (wake && state._tag === "waiting") {
          gate.userAction(environmentId);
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
   * Reads a shown entry again: a ready one is replaced (its stored file freed by the rule above),
   * a failed one starts over, and the read in progress goes on. With `wake` (the default) this is
   * the user's action while the entry waits for the sandbox.
   */
  const retry = (
    environmentId: EnvironmentId,
    resource: ResolvableResource,
    request: {
      readonly revision?: PaddockViewRevision;
      readonly wake?: boolean;
      readonly signing?: PaddockSigning;
    } = {},
  ): void => {
    const entry = entries.get(
      sharedKey(readSpec(environmentId, resource, request.signing), request.revision ?? null),
    );
    if (entry === undefined) return;
    if (entry.state._tag === "ready" || entry.state._tag === "failed") void load(entry, true);
    if (request.wake ?? true) wakeUntilSettled(entry);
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
    resource: ResolvableResource,
    signing?: PaddockSigning,
  ): Promise<string | null> => {
    dispose();
    const slot = { abort: new AbortController(), lease: null as PaddockResourceLease | null };
    current = slot;
    try {
      const lease = await resources.open(environmentId, resource, {
        signal: slot.abort.signal,
        ...(signing === undefined ? {} : { signing }),
      });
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

export type PaddockResourceOpener = ReturnType<typeof createPaddockResourceOpener>;

/**
 * A URL for the user's action on `resource`: Paddock resources and GitHub media from `opener`
 * (an agent's file only while its files can be read), anything else from `mintServerUrl`.
 */
export function openActionUrl(input: {
  readonly environmentId: EnvironmentId;
  readonly resource: AssetResource;
  readonly signing?: PaddockSigning | undefined;
  readonly canReadAgentFiles: boolean;
  readonly opener: Pick<PaddockResourceOpener, "open">;
  readonly mintServerUrl: () => Promise<string | null>;
}): Promise<string | null> {
  const { environmentId, resource, opener } = input;
  if (isGitHubMediaResource(resource)) return opener.open(environmentId, resource);
  if (!isPaddockResource(resource)) return input.mintServerUrl();
  return canReadPaddockResource(resource, input.canReadAgentFiles)
    ? opener.open(environmentId, resource, input.signing)
    : Promise.resolve(null);
}
