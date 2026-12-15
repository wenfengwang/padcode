// @effect-diagnostics globalTimers:off - Replaced Blob URLs are revoked on a timer, outside an Effect runtime.
import {
  AgentFileTooLargeError,
  agentFolderPath,
  agentSandboxPath,
  readAgentFileChunks,
} from "@t3tools/client-runtime/agent-files";
import { paddockAttachmentMessageId } from "@t3tools/client-runtime/paddock-timeline";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { hostPreviewMimeTypeFromExtension } from "@t3tools/shared/filePreview";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react";

import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readPaddockClient } from "./paddockClient";
import { agentSessionsAtom } from "./paddockSessions";
import { reportSandboxWakeFailure, sandboxActivity } from "./sandboxActivity";

const AGENT_FILE_URL_MAX_BYTES = 256 * 1024 * 1024;
const REPLACED_URL_REVOKE_MS = 60_000;
const BLOB_URL_LIFETIME_MS = 24 * 60 * 60_000;
const isAgentFileTooLarge = Schema.is(AgentFileTooLargeError);

class AgentFileReadError extends Schema.TaggedError<AgentFileReadError>()("AgentFileReadError", {
  message: Schema.String,
}) {}

export type AgentFileResource = Extract<
  AssetResource,
  { _tag: "workspace-file" | "media-file" | "draft-workspace-file" }
>;

export interface AgentFileUrl {
  readonly url: string;
  readonly expiresAt: number;
}

export function isAgentFileResource(resource: AssetResource): resource is AgentFileResource {
  return (
    resource._tag === "workspace-file" ||
    resource._tag === "media-file" ||
    resource._tag === "draft-workspace-file"
  );
}

function sessionCwd(environmentId: EnvironmentId, threadId: string): string {
  const sessions = appAtomRegistry.get(agentSessionsAtom(environmentId));
  return agentFolderPath(sessions?.find((session) => session.id === threadId)?.cwd);
}

/** The sandbox path of a file resource: a thread's relative path is under the thread's cwd. */
export function agentFileResourcePath(
  environmentId: EnvironmentId,
  resource: AgentFileResource,
): string {
  if (resource._tag === "draft-workspace-file")
    return agentSandboxPath(resource.cwd, resource.path);
  return resource.path.startsWith("/")
    ? resource.path
    : agentSandboxPath(sessionCwd(environmentId, resource.threadId), resource.path);
}

function fileMimeType(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : (hostPreviewMimeTypeFromExtension(name.slice(dot)) ?? "");
}

/** Reads a sandbox file whole, in byte ranges, as a Blob typed by its extension. */
export async function readAgentFileBlob(
  environmentId: EnvironmentId,
  path: string,
  signal?: AbortSignal,
): Promise<Blob> {
  const files = readPaddockClient().agent(environmentId).files;
  try {
    const chunks = await readAgentFileChunks(
      (range) => files.read(path, { range }, signal ? { signal } : undefined),
      { maxBytes: AGENT_FILE_URL_MAX_BYTES },
    );
    return new Blob(chunks as Array<Uint8Array<ArrayBuffer>>, { type: fileMimeType(path) });
  } catch (cause) {
    const wake = reportSandboxWakeFailure(environmentId, cause);
    if (wake !== null) throw new Error(wake, { cause });
    if (isAgentFileTooLarge(cause)) {
      throw new Error(m(msg("This file is too large to open in the browser.")), { cause });
    }
    throw cause;
  }
}

/** An SVG is shown from a data: URL, whose origin is opaque wherever it is opened. */
export async function agentFileDisplayUrl(blob: Blob): Promise<string> {
  if (blob.type !== "image/svg+xml") return URL.createObjectURL(blob);
  return `data:image/svg+xml;base64,${Base64.encode(new Uint8Array(await blob.arrayBuffer()))}`;
}

/** Reads one attachment of a session's input (`session.readAttachment`). */
export async function readSessionAttachmentBlob(
  sessionId: string,
  attachmentId: string,
  name: string,
  mimeType: string,
): Promise<Blob> {
  const content = await readPaddockClient()
    .session(sessionId)
    .readAttachment(paddockAttachmentMessageId(attachmentId), name);
  return new Blob([content.data as Uint8Array<ArrayBuffer>], { type: mimeType });
}

const pathKey = (environmentId: EnvironmentId, path: string) =>
  JSON.stringify([environmentId, path]);

export function agentFileUrlKey(
  environmentId: EnvironmentId,
  resource: AgentFileResource,
  revision: string | null | undefined,
): string {
  return JSON.stringify([
    environmentId,
    agentFileResourcePath(environmentId, resource),
    revision ?? null,
  ]);
}

const mountedKeys = new Map<string, Set<string>>();

/**
 * A Blob URL of a sandbox file per (agent, path, revision), revoked once the atom is dropped.
 * Rendering never wakes the sandbox: while it sleeps the atom waits, and it reads once the
 * sandbox is awake or the user acts on the agent, which is also how a failed read retries.
 */
export const agentFileUrlAtom = Atom.family((key: string) => {
  const [environmentId, path] = JSON.parse(key) as [EnvironmentId, string, string | null];
  const filePathKey = pathKey(environmentId, path);
  return Atom.make((get) => {
    let waiting = false;
    const keys = mountedKeys.get(filePathKey) ?? new Set<string>();
    mountedKeys.set(filePathKey, keys);
    keys.add(key);
    get.addFinalizer(() => {
      keys.delete(key);
      if (keys.size === 0) mountedKeys.delete(filePathKey);
    });
    get.addFinalizer(
      sandboxActivity.onAwake(environmentId, () => {
        if (waiting) get.refreshSelf();
      }),
    );
    const read = Effect.tryPromise({
      try: (signal) => readAgentFileBlob(environmentId, path, signal),
      catch: (cause) =>
        new AgentFileReadError({ message: cause instanceof Error ? cause.message : String(cause) }),
    }).pipe(
      Effect.tapError(() =>
        Effect.sync(() => {
          waiting = true;
        }),
      ),
      Effect.flatMap((blob) => Effect.promise(() => agentFileDisplayUrl(blob))),
      Effect.flatMap((url) =>
        Effect.map(Clock.currentTimeMillis, (now): AgentFileUrl => {
          get.addFinalizer(() => URL.revokeObjectURL(url));
          return { url, expiresAt: now + BLOB_URL_LIFETIME_MS };
        }),
      ),
    );
    return Effect.promise(() => sandboxActivity.isAwake(environmentId).catch(() => false)).pipe(
      Effect.flatMap((awake) => {
        if (awake) return read;
        waiting = true;
        return Effect.never;
      }),
    );
  }).pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`agent-file-url:${key}`));
});

/** The Blob URLs of several sandbox files, by `agentFileUrlKey`s (a JSON list); null until read. */
export const agentFileUrlListAtom = Atom.family((keys: string) =>
  Atom.make((get) =>
    (JSON.parse(keys) as string[]).map((key) => {
      const result = get(agentFileUrlAtom(key));
      return AsyncResult.isSuccess(result) ? result.value.url : null;
    }),
  ).pipe(Atom.withLabel(`agent-file-urls:${keys}`)),
);

function settledUrl(
  atom: Atom.Atom<AsyncResult.AsyncResult<AgentFileUrl, AgentFileReadError>>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let done = false;
    const unsubscribe = appAtomRegistry.subscribe(
      atom,
      (result) => {
        if (done || result.waiting || result._tag === "Initial") return;
        done = true;
        queueMicrotask(() => unsubscribe());
        if (result._tag === "Success") resolve(result.value.url);
        else reject(new Error(m(msg("The file could not be loaded. Try again."))));
      },
      { immediate: true },
    );
  });
}

const mintedUrls = new Map<string, string>();

function mintBlobUrl(key: string, url: string): string {
  const previous = mintedUrls.get(key);
  mintedUrls.set(key, url);
  if (previous !== undefined) {
    setTimeout(() => URL.revokeObjectURL(previous), REPLACED_URL_REVOKE_MS);
  }
  return url;
}

/**
 * The user asked for the file again (open, retry, save), which may wake the sandbox. Previews
 * on screen read it again and the URL of one of them is returned; with none, a URL is minted
 * for `purpose`, replacing the one minted before for the same file and purpose.
 */
export async function refreshAgentFileUrl(
  environmentId: EnvironmentId,
  resource: AgentFileResource,
  purpose: string,
): Promise<string> {
  sandboxActivity.userAction(environmentId);
  const path = agentFileResourcePath(environmentId, resource);
  const mounted = Array.from(mountedKeys.get(pathKey(environmentId, path)) ?? []);
  for (const key of mounted) appAtomRegistry.refresh(agentFileUrlAtom(key));
  const [first] = mounted;
  if (first !== undefined) return settledUrl(agentFileUrlAtom(first));
  return mintBlobUrl(
    JSON.stringify([environmentId, path, purpose]),
    await agentFileDisplayUrl(await readAgentFileBlob(environmentId, path)),
  );
}

/** A URL of a session attachment for `purpose`, replacing the one minted before for it. */
export async function sessionAttachmentUrl(
  sessionId: string,
  attachmentId: string,
  name: string,
  mimeType: string,
  purpose: string,
): Promise<string> {
  return mintBlobUrl(
    JSON.stringify([sessionId, attachmentId, purpose]),
    await agentFileDisplayUrl(
      await readSessionAttachmentBlob(sessionId, attachmentId, name, mimeType),
    ),
  );
}

/** Saves a Blob as a download named `name`. */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 30_000);
}
