import {
  createPaddockResourceOpener,
  createPaddockResourceUrls,
} from "@t3tools/client-runtime/state/paddock-resource-urls";
import { useEffect, useState } from "react";

import { m } from "../i18n/messages";
import {
  keepAttachmentFile,
  keptAttachmentFile,
  writeAttachmentFileChunks,
} from "../lib/attachmentDownload";
import { signAgentFileUrl, signGitHubMediaUrl } from "../padcodeApi";
import { appAtomRegistry } from "./atom-registry";
import { agentScopeAtom } from "./agents";
import { readPaddockClient } from "./paddockClient";
import { agentSessionsAtom } from "./paddockSessions";
import { sandboxActivity } from "./sandboxActivity";

const MAX_BYTES = 512 * 1024 * 1024;
const KEEP = () => {};

export const paddockResourceUrls = createPaddockResourceUrls({
  paddock: readPaddockClient,
  access: { registry: appAtomRegistry, agentScopeAtom },
  gate: sandboxActivity,
  signer: { file: signAgentFileUrl, gitHubMedia: signGitHubMediaUrl },
  sessionCwd: (environmentId, sessionId) =>
    appAtomRegistry
      .get(agentSessionsAtom(environmentId))
      ?.find((session) => session.id === sessionId)?.cwd,
  store: {
    write: async (file, chunks) => {
      const saved = await writeAttachmentFileChunks({
        chunks,
        attachment: { name: file.name, mimeType: file.mimeType || "application/octet-stream" },
      });
      return { url: saved.uri, free: saved.dispose };
    },
    kept: async (key) => {
      const url = await keptAttachmentFile(key);
      return url === null ? null : { url, free: KEEP };
    },
    keep: async (key, file, chunks) => ({
      url: await keepAttachmentFile({ key, name: file.name, chunks }),
      free: KEEP,
    }),
  },
  maxBytes: MAX_BYTES,
  m,
});

/** One lease at a time for this component, let go when it opens again or goes away. */
export function usePaddockResourceOpener() {
  const [opener] = useState(() => createPaddockResourceOpener(paddockResourceUrls));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lets go of this component's lease when it goes away
  useEffect(() => () => opener.dispose(), [opener]);
  return opener;
}
