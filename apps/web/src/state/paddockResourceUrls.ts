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
import { createContext, use, useEffect, useState } from "react";

import { saveUrl } from "../lib/saveFile";
import { m } from "../i18n/messages";
import { signAgentFileUrl, signGitHubMediaUrl } from "../padcodeApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readPaddockClient } from "./paddockClient";
import { agentSessionsAtom } from "./paddockSessions";
import { sandboxActivity } from "./sandboxActivity";

const MAX_BYTES = 256 * 1024 * 1024;
const KEPT_MAX_BYTES = 64 * 1024 * 1024;

async function blobOf(type: string, chunks: AsyncIterable<Uint8Array>): Promise<Blob> {
  const parts: Uint8Array<ArrayBuffer>[] = [];
  for await (const chunk of chunks) parts.push(chunk as Uint8Array<ArrayBuffer>);
  return new Blob(parts, { type });
}

const HOLDS_NOTHING = () => {};

/** SVG is served as a data: URL, whose origin is opaque wherever it is opened; the rest as Blob URLs. */
async function served(blob: Blob): Promise<PaddockStoredFile> {
  if (blob.type !== "image/svg+xml") {
    const url = URL.createObjectURL(blob);
    return { url, free: () => URL.revokeObjectURL(url) };
  }
  const url = await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
  return { url, free: HOLDS_NOTHING };
}

/** Blob URLs; kept attachments stay in this tab's memory, oldest dropped past a byte budget. */
function createBlobStore(): PaddockResourceStore {
  const kept = new Map<string, Blob>();
  let keptBytes = 0;
  const drop = (key: string) => {
    const blob = kept.get(key);
    if (blob === undefined) return;
    kept.delete(key);
    keptBytes -= blob.size;
  };
  return {
    write: async (file, chunks) => served(await blobOf(file.mimeType, chunks)),
    kept: async (key) => {
      const blob = kept.get(key);
      if (blob === undefined) return null;
      kept.delete(key);
      kept.set(key, blob);
      return served(blob);
    },
    keep: async (key, file, chunks) => {
      const blob = await blobOf(file.mimeType, chunks);
      drop(key);
      if (blob.size > KEPT_MAX_BYTES) return served(blob);
      kept.set(key, blob);
      keptBytes += blob.size;
      for (const oldest of kept.keys()) {
        if (keptBytes <= KEPT_MAX_BYTES || oldest === key) break;
        drop(oldest);
      }
      return served(blob);
    },
  };
}

export const paddockResourceUrls = createPaddockResourceUrls({
  paddock: readPaddockClient,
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
  const lease = await paddockResourceUrls.open(environmentId, resource);
  try {
    await saveUrl(lease.url, name);
  } finally {
    lease.release();
  }
}
