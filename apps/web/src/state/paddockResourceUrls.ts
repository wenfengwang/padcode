import { sha256 } from "@noble/hashes/sha2.js";
import type { PaddockClient } from "@paddockai/client";
import {
  createPaddockResourceOpener,
  createPaddockResourceUrls,
  OPEN_RESOURCE_GATE,
  type PaddockResource,
  type PaddockResourceStore,
  type PaddockStoredFile,
  type PaddockResourceUrls,
  type PaddockSigning,
} from "@t3tools/client-runtime/state/paddock-resource-urls";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Hex from "effect/encoding/Hex";
import { createContext, use, useEffect, useState } from "react";

import { displayableBytesUrl } from "../lib/displayableBytesUrl";
import { saveBlob } from "../lib/saveFile";
import { m } from "../i18n/messages";
import { signAgentFileUrl, signGitHubMediaUrl } from "../padcodeApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentScopeAtom } from "./agents";
import { readPaddockClient } from "./paddockClient";
import { agentSessionsAtom } from "./paddockSessions";
import { sandboxActivity } from "./sandboxActivity";

const MAX_BYTES = 256 * 1024 * 1024;
const KEPT_MAX_BYTES = 64 * 1024 * 1024;

async function collect(
  chunks: AsyncIterable<Uint8Array>,
  digest?: ReturnType<typeof sha256.create>,
) {
  const parts: Uint8Array[] = [];
  for await (const chunk of chunks) {
    digest?.update(chunk);
    parts.push(chunk);
  }
  return parts;
}

function bytesOf(parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function served(bytes: Uint8Array<ArrayBuffer>, mimeType: string): PaddockStoredFile {
  const url = displayableBytesUrl(bytes, mimeType);
  return { url, free: () => URL.revokeObjectURL(url) };
}

/** Kept attachments stay in this tab's memory, oldest dropped past a byte budget. */
function createBlobStore(): PaddockResourceStore {
  const kept = new Map<
    string,
    { readonly bytes: Uint8Array<ArrayBuffer>; readonly type: string }
  >();
  let keptBytes = 0;
  const drop = (key: string) => {
    const file = kept.get(key);
    if (file === undefined) return;
    kept.delete(key);
    keptBytes -= file.bytes.length;
  };
  return {
    write: async (file, chunks, previous) => {
      const digest = previous === undefined ? undefined : sha256.create();
      const parts = await collect(chunks, digest);
      if (!digest) return served(bytesOf(parts), file.mimeType);
      const fileRevision = Hex.encode(digest.digest());
      return previous?.fileRevision === fileRevision
        ? previous
        : { ...served(bytesOf(parts), file.mimeType), fileRevision };
    },
    kept: async (key) => {
      const file = kept.get(key);
      if (file === undefined) return null;
      kept.delete(key);
      kept.set(key, file);
      return served(file.bytes, file.type);
    },
    keep: async (key, file, chunks) => {
      const bytes = bytesOf(await collect(chunks));
      drop(key);
      if (bytes.length > KEPT_MAX_BYTES) return served(bytes, file.mimeType);
      kept.set(key, { bytes, type: file.mimeType });
      keptBytes += bytes.length;
      for (const oldest of kept.keys()) {
        if (keptBytes <= KEPT_MAX_BYTES || oldest === key) break;
        drop(oldest);
      }
      return served(bytes, file.mimeType);
    },
  };
}

export const paddockResourceUrls = createPaddockResourceUrls({
  paddock: readPaddockClient,
  access: { registry: appAtomRegistry, agentScopeAtom },
  gate: sandboxActivity,
  signer: { file: signAgentFileUrl, gitHubMedia: signGitHubMediaUrl },
  sessionCwd: (environmentId, sessionId) =>
    appAtomRegistry
      .get(agentSessionsAtom(environmentId))
      ?.find((session) => session.id === sessionId)?.cwd,
  store: createBlobStore(),
  maxBytes: MAX_BYTES,
  m,
});

/** The resources of a guest's shared page, read with the guest's own client. */
export function createGuestResourceUrls(client: PaddockClient): PaddockResourceUrls {
  return createPaddockResourceUrls({
    paddock: () => client,
    gate: OPEN_RESOURCE_GATE,
    sessionCwd: () => null,
    store: createBlobStore(),
    maxBytes: MAX_BYTES,
    m,
  });
}

export const PaddockResourcesContext = createContext<PaddockResourceUrls>(paddockResourceUrls);

export function usePaddockResources(): PaddockResourceUrls {
  return use(PaddockResourcesContext);
}

/** One lease at a time for this component, let go when it opens again or goes away. */
export function usePaddockResourceOpener() {
  const resources = usePaddockResources();
  const [opener] = useState(() => createPaddockResourceOpener(resources));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lets go of this component's lease when it goes away
  useEffect(() => () => opener.dispose(), [opener]);
  return opener;
}

export interface PaddockResourceRead {
  readonly url: string | null;
  readonly failed: boolean;
  readonly retry: () => void;
}

export function usePaddockResourceRead(
  environmentId: EnvironmentId | null,
  resource: PaddockResource | null,
  signing?: PaddockSigning,
): PaddockResourceRead {
  const opener = usePaddockResourceOpener();
  const [attempt, setAttempt] = useState(0);
  const target =
    environmentId === null || resource === null
      ? null
      : JSON.stringify([environmentId, resource, attempt]);
  const [read, setRead] = useState<{
    readonly target: string;
    readonly url: string | null;
    readonly failed: boolean;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the viewer's lease for the resource it shows and lets go when it changes
  useEffect(() => {
    if (target === null || environmentId === null || resource === null) {
      opener.dispose();
      return;
    }
    let shown = true;
    opener.open(environmentId, resource, signing).then(
      (url) => {
        if (shown && url !== null) setRead({ target, url, failed: false });
      },
      () => {
        if (shown) setRead({ target, url: null, failed: true });
      },
    );
    return () => {
      shown = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- `target` names the environment, resource and attempt
  }, [opener, target]);
  const current = read !== null && read.target === target ? read : null;
  return {
    url: current?.url ?? null,
    failed: current?.failed ?? false,
    retry: () => setAttempt((value) => value + 1),
  };
}

export async function readPaddockResourceBlob(
  environmentId: EnvironmentId,
  resource: PaddockResource,
): Promise<Blob> {
  const lease = await paddockResourceUrls.open(environmentId, resource);
  try {
    return await (await fetch(lease.url)).blob();
  } finally {
    lease.release();
  }
}

export async function downloadPaddockResource(
  environmentId: EnvironmentId,
  resource: PaddockResource,
  name: string,
): Promise<void> {
  saveBlob(await readPaddockResourceBlob(environmentId, resource), name);
}
