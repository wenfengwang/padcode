import { useMessages } from "gt-react";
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

import {
  canReadPaddockResource,
  isGitHubMediaResource,
  isPaddockResource,
  type PaddockResource,
  type PaddockSigning,
} from "@t3tools/client-runtime/state/paddock-resource-urls";
import { useAgentFilesAccess } from "~/state/agentFiles";
import { usePaddockResourceOpener, usePaddockResources } from "~/state/paddockResourceUrls";
import { assetEnvironment } from "~/state/assets";
import { useFilesystemReadAccess } from "~/state/filesystem";
import { usePreparedConnection } from "~/state/session";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

export { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";

export type AssetUrlState = RuntimeAssetUrlState & {
  readonly waiting?: boolean;
  /** A Paddock resource that waits for its agent's sandbox to wake; `retry` wakes it. */
  readonly asleep?: boolean;
};

const NEVER_EXPIRES = Number.MAX_SAFE_INTEGER;

/** An agent file an element loads by itself, read in ranges from a signed URL. */
export const STREAMED: PaddockSigning = {};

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
  signing?: PaddockSigning,
): AssetUrlState {
  const resources = usePaddockResources();
  const gitHubMedia = resource !== null && isGitHubMediaResource(resource) ? resource : null;
  const paddockResource = resource !== null && isPaddockResource(resource) ? resource : null;
  const t3Resource = paddockResource === null && gitHubMedia === null ? resource : null;
  const paddockAccess = useAgentFilesAccess(paddockResource === null ? null : environmentId);
  const paddockAtom: Atom.Atom<
    AsyncResult.AsyncResult<
      { readonly url: string; readonly readAt: number; readonly expiresAt?: number },
      unknown
    >
  > =
    environmentId !== null && gitHubMedia !== null
      ? resources.view(environmentId, gitHubMedia)
      : paddockResource === null ||
          environmentId === null ||
          !canReadPaddockResource(paddockResource, paddockAccess.canReadFiles)
        ? EMPTY_ASSET_URL_ATOM
        : resources.view(environmentId, paddockResource, revision, signing);
  const paddockResult = useAtomValue(paddockAtom);
  const blocked = blockedAssetUrlState(
    t3Resource,
    useFilesystemReadAccess(t3Resource === null ? null : environmentId, useMessages()),
  );
  const preparedConnection = usePreparedConnection(t3Resource === null ? null : environmentId);
  const result = useAtomValue(
    blocked !== null || environmentId === null || t3Resource === null
      ? EMPTY_ASSET_URL_ATOM
      : revision === undefined
        ? assetEnvironment.createUrl({ environmentId, input: { resource: t3Resource } })
        : revisionedAssetUrl({ environmentId, input: { resource: t3Resource }, revision }),
  );
  if (paddockResource !== null || gitHubMedia !== null) {
    const paddockBlocked =
      paddockResource === null ? null : blockedAssetUrlState(paddockResource, paddockAccess);
    if (paddockBlocked !== null) return paddockBlocked;
    if (AsyncResult.isFailure(paddockResult)) return { _tag: "Failure" };
    if (!AsyncResult.isSuccess(paddockResult))
      return paddockResult.waiting ? { _tag: "Loading" } : { _tag: "Loading", asleep: true };
    return {
      _tag: "Success",
      url: paddockResult.value.url,
      expiresAt: paddockResult.value.expiresAt ?? NEVER_EXPIRES,
    };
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

/** Pass the `revision` its view uses, so a failed view of a workspace file reads again too. */
export function useAssetUrlRefresh(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
  signing?: PaddockSigning,
): () => Promise<string | null> {
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const refresh = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const resources = usePaddockResources();
  const opener = usePaddockResourceOpener();
  return async () => {
    if (environmentId === null || resource === null) return null;
    if (isGitHubMediaResource(resource)) {
      void resources.retry(environmentId, resource, { evict: true });
      return opener.open(environmentId, resource);
    }
    if (isPaddockResource(resource)) {
      void resources.retry(
        environmentId,
        resource,
        signing === undefined
          ? { revision: revision ?? null }
          : { revision: revision ?? null, evict: true, signing },
      );
      return opener.open(environmentId, resource, signing);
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
  const paddockAccess = useAgentFilesAccess(environmentId);
  const readable = (resource: AssetResource) =>
    isPaddockResource(resource) && canReadPaddockResource(resource, paddockAccess.canReadFiles);
  const paddockUrls = useAtomValue(
    usePaddockResources().views(
      environmentId,
      resources.filter((resource): resource is PaddockResource => readable(resource)),
    ),
  );
  const allowedResources = resources.filter(
    (resource) => !isPaddockResource(resource) && (canReadFiles || !isFileResource(resource)),
  );
  const results = useAtomValue(
    assetEnvironment.createUrls({
      environmentId,
      resources: allowedResources,
    }),
  );
  const urls: Array<string | null> = [];
  let resultIndex = 0;
  let paddockIndex = 0;
  for (const resource of resources) {
    if (isPaddockResource(resource)) {
      urls.push(readable(resource) ? (paddockUrls[paddockIndex++] ?? null) : null);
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
