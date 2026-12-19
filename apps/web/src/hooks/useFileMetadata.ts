import {
  AuthFilesystemReadScope,
  FILESYSTEM_METADATA_PATH_MAX_LENGTH,
  type EnvironmentId,
  type FilesystemEntryMetadata,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  joinPath,
  parseFileUrlHref,
  resolvePathLinkTarget,
  splitFilePathPosition,
} from "@t3tools/shared/fileLinks";
import {
  isAbsolutePath,
  isNetworkPath,
  isWindowsAbsolutePath,
  normalizeFileMetadataPath,
} from "@t3tools/shared/path";
import { safeDecodeURIComponent } from "@t3tools/shared/markdownLinks";
import { useContext } from "react";

import { agentFileMetadata, readAgentFileMetadata, useAgentFilesAccess } from "../state/agentFiles";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { projectEnvironment } from "../state/projects";
import { useEnvironmentQueryData } from "../state/query";
import { FileMetadataThreadContext } from "./FileMetadataThreadProvider";

function fileMetadataPath(path: string, cwd: string | undefined, literal: boolean): string | null {
  const uri = /^file:\/\//iu.test(path) ? parseFileUrlHref(path) : null;
  const hostPath = literal ? path : splitFilePathPosition(path).path;
  const targetPath = normalizeFileMetadataPath(
    uri
      ? safeDecodeURIComponent(uri.path)
      : hostPath.startsWith("~/") || !cwd
        ? hostPath
        : // A POSIX name may end in `:<digits>`; Windows names cannot contain `:`.
          literal && !isWindowsAbsolutePath(cwd)
          ? isAbsolutePath(hostPath)
            ? hostPath
            : joinPath(cwd, hostPath.replace(/^(?:\.\/)+/, ""), "/")
          : resolvePathLinkTarget(hostPath, cwd),
  );
  const absolute = isAbsolutePath(targetPath) || targetPath.startsWith("~/");
  // Servers stat what they are asked about, and a network path leaks the
  // Windows user's NTLM credentials to its host before any chip is clicked.
  return absolute &&
    !isNetworkPath(targetPath) &&
    targetPath.length <= FILESYSTEM_METADATA_PATH_MAX_LENGTH
    ? targetPath
    : null;
}

export async function canDownloadAgentLink(environmentId: EnvironmentId, path: string) {
  const target = fileMetadataPath(path, undefined, true);
  if (target === null || !readEnvironmentScope(environmentId, AuthFilesystemReadScope))
    return false;
  try {
    const metadata = await readAgentFileMetadata(environmentId, target);
    return metadata === null || metadata.kind === "file";
  } catch {
    return false;
  }
}

export function getFileMetadataQueryAtom(
  environmentId: EnvironmentId,
  path: string,
  cwd?: string,
  threadRef?: ScopedThreadRef | null,
  literal = false,
) {
  const targetPath = fileMetadataPath(path, cwd, literal);
  return targetPath === null
    ? null
    : projectEnvironment.fileMetadata({
        environmentId,
        input: {
          path: targetPath,
          ...(threadRef?.environmentId === environmentId ? { threadId: threadRef.threadId } : {}),
        },
      });
}

export function useFileMetadata(
  environmentId: EnvironmentId | null | undefined,
  path: string,
  cwd?: string,
): FilesystemEntryMetadata | null {
  const agent = useAgentFilesAccess(environmentId ?? null).canReadFiles;
  const canRead = useEnvironmentScope(
    agent ? null : (environmentId ?? null),
    AuthFilesystemReadScope,
  );
  const threadRef = useContext(FileMetadataThreadContext);
  const agentPath = agent ? fileMetadataPath(path, cwd, true) : null;
  // Data only: a message can hold dozens of file links, and the full result re-renders each
  // one on every refetch's `waiting` and `timestamp` change.
  return useEnvironmentQueryData<FilesystemEntryMetadata | null, unknown>(
    !environmentId
      ? null
      : agent
        ? agentPath === null
          ? null
          : agentFileMetadata({ environmentId, input: { path: agentPath } })
        : canRead
          ? getFileMetadataQueryAtom(environmentId, path, cwd, threadRef, true)
          : null,
  );
}
