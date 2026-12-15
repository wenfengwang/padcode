import * as Dialog from "../../components/ui/Dialog";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useGT } from "gt-react-native";
import { m } from "../../i18n/messages";
import { useEffect, useRef } from "react";

import { shareAttachmentUrl } from "../../lib/attachmentDownload";
import { openAssetUrl } from "../../state/assets";
import { fileChipShareSource, type FileChipTarget } from "./fileChipMenu";

export function useFileChipShare(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  sourceIdentifier: string,
) {
  const gt = useGT();
  const requestRef = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts the in-flight file share download when the component unmounts
  useEffect(() => () => requestRef.current?.abort(), []);

  return (target: FileChipTarget) => {
    const source = fileChipShareSource(target, threadId);
    if (!source || requestRef.current) return;
    const request = new AbortController();
    requestRef.current = request;
    void (async () => {
      const lease = await openAssetUrl(environmentId, source.resource, request.signal);
      if (lease === null)
        throw new Error(gt`The file could not be loaded. Reconnect and try again.`);
      if (request.signal.aborted) return lease.release();
      await shareAttachmentUrl({
        url: lease.url,
        attachment: source,
        signal: request.signal,
        sourceIdentifier,
      }).finally(lease.release);
    })()
      .catch((error: unknown) => {
        if (!request.signal.aborted) {
          Dialog.alert(gt`Could not share file`, errorDisplayMessage(error, m) ?? gt`Try again.`);
        }
      })
      .finally(() => {
        if (requestRef.current === request) {
          requestRef.current = null;
        }
      });
  };
}
