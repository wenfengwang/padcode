import { useMessages } from "gt-react";
import { useId } from "react";
import { useAtomValue } from "@effect/atom-react";
import {
  type AssetUrlState as RuntimeAssetUrlState,
  assetUrlStateFromResult,
  blockedAssetUrlState,
  EMPTY_ASSET_URL_ATOM,
  makeRevisionedAssetUrlFamily,
  resolveAssetUrl,
} from "@t3tools/client-runtime/state/assets";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AssetResource, EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, type Atom } from "effect/reactivity";

import { useAgentFilesAccess } from "~/state/agentFiles";
import {
  agentFileUrlAtom,
  agentFileUrlKey,
  agentFileUrlListAtom,
  isAgentFileResource,
  refreshAgentFileUrl,
  sessionAttachmentUrl,
} from "~/state/agentFileUrls";
import { assetEnvironment } from "~/state/assets";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { usePreparedConnection } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

export { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";

export type AssetUrlState = RuntimeAssetUrlState & { readonly waiting?: boolean };

const revisionedAssetUrl = makeRevisionedAssetUrlFamily(assetEnvironment.createUrl);

/** Appends a revision to a minted URL; a Blob URL already stands for one revision and takes none. */
export function withAssetUrlRevision(url: string, name: string, revision: string): string {
  if (url.startsWith("blob:")) return url;
  return `${url}${url.includes("?") ? "&" : "?"}${name}=${encodeURIComponent(revision)}`;
}

/**
 * Pass `revision` for a workspace file whose bytes can change under the same
 * path; each new revision gets a freshly minted URL.
 */
export function useAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
): AssetUrlState {
  const agentFile = resource !== null && isAgentFileResource(resource) ? resource : null;
  const t3Resource = agentFile === null ? resource : null;
  const agentFileAccess = useAgentFilesAccess(agentFile === null ? null : environmentId);
  const agentFileAtom: Atom.Atom<
    AsyncResult.AsyncResult<{ readonly url: string; readonly expiresAt: number }, unknown>
  > =
    agentFile === null || environmentId === null || !agentFileAccess.canReadFiles
      ? EMPTY_ASSET_URL_ATOM
      : agentFileUrlAtom(agentFileUrlKey(environmentId, agentFile, revision));
  const agentFileResult = useAtomValue(agentFileAtom);
  const blocked = blockedAssetUrlState(
    t3Resource,
    useFilesystemReadAccess(agentFile === null ? environmentId : null, useMessages()),
  );
  const preparedConnection = usePreparedConnection(agentFile === null ? environmentId : null);
  const result = useAtomValue(
    blocked !== null || environmentId === null || t3Resource === null
      ? EMPTY_ASSET_URL_ATOM
      : revision === undefined
        ? assetEnvironment.createUrl({ environmentId, input: { resource: t3Resource } })
        : revisionedAssetUrl({ environmentId, input: { resource: t3Resource }, revision }),
  );
  if (agentFile !== null) {
    const agentFileBlocked = blockedAssetUrlState(agentFile, agentFileAccess);
    if (agentFileBlocked !== null) return agentFileBlocked;
    if (AsyncResult.isFailure(agentFileResult)) return { _tag: "Failure" };
    if (!AsyncResult.isSuccess(agentFileResult)) return { _tag: "Loading" };
    return { _tag: "Success", ...agentFileResult.value };
  }
  if (blocked !== null) return blocked;
  return {
    ...assetUrlStateFromResult(
      result,
      preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null,
    ),
    ...(result.waiting ? { waiting: true } : {}),
  };
}

/** `sessionId` reads an `attachment` resource from that Paddock session. */
export function useAssetUrlRefresh(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  sessionId?: string | null,
): () => Promise<string | null> {
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const refresh = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const purpose = useId();
  return async () => {
    if (environmentId === null || resource === null) return null;
    if (isAgentFileResource(resource)) {
      return refreshAgentFileUrl(environmentId, resource, purpose);
    }
    if (resource._tag === "attachment" && sessionId) {
      return sessionAttachmentUrl(
        sessionId,
        resource.attachmentId,
        resource.fileName ?? "",
        resource.mimeType ?? "",
        purpose,
      );
    }
    if (httpBaseUrl === null) return null;
    const result = await refresh({ environmentId, input: { resource } });
    if (result._tag === "Failure") throw squashAtomCommandFailure(result);
    return resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
  };
}

export function useAssetUrls(
  environmentId: EnvironmentId,
  resources: ReadonlyArray<AssetResource>,
): ReadonlyArray<string | null> {
  const preparedConnection = usePreparedConnection(environmentId);
  const { canReadFiles } = useFilesystemReadAccess(environmentId);
  const agentFileAccess = useAgentFilesAccess(environmentId);
  const agentFileKeys = agentFileAccess.canReadFiles
    ? resources.flatMap((resource) =>
        isAgentFileResource(resource) ? [agentFileUrlKey(environmentId, resource, null)] : [],
      )
    : [];
  const agentFileUrls = useAtomValue(agentFileUrlListAtom(JSON.stringify(agentFileKeys)));
  const allowedResources = resources.filter(
    (resource) => !isAgentFileResource(resource) && (canReadFiles || !isFileResource(resource)),
  );
  const results = useAtomValue(
    assetEnvironment.createUrls({
      environmentId,
      resources: allowedResources,
    }),
  );
  const urls: Array<string | null> = [];
  let resultIndex = 0;
  let agentFileIndex = 0;
  for (const resource of resources) {
    if (isAgentFileResource(resource)) {
      urls.push(agentFileAccess.canReadFiles ? (agentFileUrls[agentFileIndex++] ?? null) : null);
      continue;
    }
    if (!canReadFiles && isFileResource(resource)) {
      urls.push(null);
      continue;
    }
    const result = results[resultIndex];
    resultIndex += 1;
    urls.push(
      preparedConnection._tag === "Some" && result && AsyncResult.isSuccess(result)
        ? resolveAssetUrl(preparedConnection.value.httpBaseUrl, result.value.relativeUrl)
        : null,
    );
  }
  return urls;
}

function isFileResource(resource: AssetResource): boolean {
  return (
    resource._tag === "workspace-file" ||
    resource._tag === "media-file" ||
    resource._tag === "draft-workspace-file" ||
    (resource._tag === "native-app-icon" && resource.app._tag === "app-path")
  );
}
