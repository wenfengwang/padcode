import {
  createPaddockResourceUrls,
  type PaddockResource,
} from "@t3tools/client-runtime/state/paddock-resource-urls";
import type { EnvironmentId } from "@t3tools/contracts";

import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readPaddockClient } from "./paddockClient";
import { agentSessionsAtom } from "./paddockSessions";
import { sandboxActivity } from "./sandboxActivity";

const MAX_BYTES = 256 * 1024 * 1024;
const DOWNLOAD_URL_RELEASE_MS = 30_000;

export const paddockResourceUrls = createPaddockResourceUrls({
  paddock: readPaddockClient,
  sandbox: sandboxActivity,
  registry: appAtomRegistry,
  sessionCwd: (environmentId, sessionId) =>
    appAtomRegistry
      .get(agentSessionsAtom(environmentId))
      ?.find((session) => session.id === sessionId)?.cwd,
  store: {
    save: async (file, chunks) => {
      const parts: Uint8Array<ArrayBuffer>[] = [];
      for await (const chunk of chunks) parts.push(chunk as Uint8Array<ArrayBuffer>);
      return URL.createObjectURL(new Blob(parts, { type: file.mimeType }));
    },
    release: (url) => URL.revokeObjectURL(url),
  },
  maxBytes: MAX_BYTES,
  m,
});

export async function readPaddockResourceBlob(
  environmentId: EnvironmentId,
  resource: PaddockResource,
): Promise<Blob> {
  const url = await paddockResourceUrls.saveResource(environmentId, resource);
  try {
    return await (await fetch(url)).blob();
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** Saves a Paddock resource as a download named `name`. */
export async function downloadPaddockResource(
  environmentId: EnvironmentId,
  resource: PaddockResource,
  name: string,
): Promise<void> {
  const url = await paddockResourceUrls.saveResource(environmentId, resource);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_URL_RELEASE_MS);
}
