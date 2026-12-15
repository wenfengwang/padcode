import { createPaddockResourceUrls } from "@t3tools/client-runtime/state/paddock-resource-urls";

import { m } from "../i18n/messages";
import { type AttachmentPreviewFile, writeAttachmentFileChunks } from "../lib/attachmentDownload";
import { appAtomRegistry } from "./atom-registry";
import { readPaddockClient } from "./paddockClient";
import { agentSessionsAtom } from "./paddockSessions";
import { sandboxActivity } from "./sandboxActivity";

const MAX_BYTES = 512 * 1024 * 1024;
const files = new Map<string, AttachmentPreviewFile>();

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
      const saved = await writeAttachmentFileChunks({
        chunks,
        attachment: { name: file.name, mimeType: file.mimeType || "application/octet-stream" },
      });
      files.set(saved.uri, saved);
      return saved.uri;
    },
    release: (url) => {
      files.get(url)?.dispose();
      files.delete(url);
    },
  },
  maxBytes: MAX_BYTES,
  m,
});
