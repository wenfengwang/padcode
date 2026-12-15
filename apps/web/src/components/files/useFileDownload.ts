import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";

import { m } from "~/i18n/messages";
import { useAgentFilesAccess } from "~/state/agentFiles";
import { downloadPaddockResource } from "~/state/paddockResourceUrls";

import { toastManager } from "../ui/toast";

export function useFileDownload(environmentId: EnvironmentId | null) {
  const gt = useGT();
  const { canReadFiles } = useAgentFilesAccess(environmentId);
  if (!canReadFiles || environmentId === null) return null;
  return (cwd: string, filePath: string | Promise<string>) =>
    void (async () => {
      const path = await filePath;
      await downloadPaddockResource(
        environmentId,
        { _tag: "draft-workspace-file", cwd, path },
        path.split(/[\\/]/).at(-1) || path,
      );
    })().catch((cause: unknown) =>
      toastManager.add({
        type: "error",
        title: gt`Could not download file`,
        description: thrownErrorMessage(cause, m) ?? gt`Please try again.`,
      }),
    );
}
