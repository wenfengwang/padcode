import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { agentSandboxPath } from "@t3tools/client-runtime/agent-files";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { m } from "~/i18n/messages";
import { useAgentFilesAccess } from "~/state/agentFiles";
import { readAgentFileBlob, saveBlob } from "~/state/agentFileUrls";

import { toastManager } from "../ui/toast";

export function useFileDownload(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const { canReadFiles } = useAgentFilesAccess(environmentId);
  if (!canReadFiles || environmentId === null) return null;
  return (cwd: string, filePath: string | Promise<string>) =>
    void (async () => {
      const path = await filePath;
      const blob = await readAgentFileBlob(environmentId, agentSandboxPath(cwd, path));
      saveBlob(blob, path.split(/[\\/]/).at(-1) || path);
    })().catch((cause: unknown) =>
      toastManager.add({
        type: "error",
        title: gt`Could not download file`,
        description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
      }),
    );
}
