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
  isResolvableResource,
  openActionUrl,
  type PaddockAttachmentResource,
  type PaddockResourceUrl,
  type PaddockSigning,
  type PaddockViewRevision,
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

const revisionedAssetUrl = makeRevisionedAssetUrlFamily(assetEnvironment.createUrl);

/** Blob and data URLs already represent one revision; a query would change the URL or its bytes. */
export function withAssetUrlRevision(url: string, name: string, revision: string): string {
  if (url.startsWith("blob:") || url.startsWith("data:")) return url;
  return `${url}${url.includes("?") ? "&" : "?"}${name}=${encodeURIComponent(revision)}`;
}

export interface AssetUrlView {
  readonly state: AssetUrlState;
  /** Reads this view's resource again, at its revision, as the user's action. */
  readonly retry: () => void;
}

/**
 * A new workspace revision reloads a file. Revalidation keeps the active Blob until its bytes change.
 */
export function useAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
  mode?: PaddockSigning | "revalidate",
): AssetUrlView {
  const resources = usePaddockResources();
  const signing = mode === "revalidate" ? undefined : mode;
  const viewRevision = mode === "revalidate" ? { revalidate: revision ?? null } : revision;
  const mintServerUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const retry = () => {
    if (environmentId === null || resource === null) return;
    if (isResolvableResource(resource))
      resources.retry(environmentId, resource, {
        revision: viewRevision ?? null,
        ...(signing === undefined ? {} : { signing }),
      });
    else void mintServerUrl({ environmentId, input: { resource } });
  };
  return { state: useAssetUrlStateOf(environmentId, resource, viewRevision, signing), retry };
}

function useAssetUrlStateOf(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision: PaddockViewRevision | undefined,
  signing: PaddockSigning | undefined,
): AssetUrlState {
  const resources = usePaddockResources();
  const gitHubMedia = resource !== null && isGitHubMediaResource(resource) ? resource : null;
  const paddockResource = resource !== null && isPaddockResource(resource) ? resource : null;
  const t3Resource = paddockResource === null && gitHubMedia === null ? resource : null;
  const paddockAccess = useAgentFilesAccess(paddockResource === null ? null : environmentId);
  const paddockAtom: Atom.Atom<AsyncResult.AsyncResult<PaddockResourceUrl, unknown>> =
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
        : revisionedAssetUrl({
            environmentId,
            input: { resource: t3Resource },
            revision:
              typeof revision === "object" && revision !== null ? revision.revalidate : revision,
          }),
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
      ...(paddockResult.value.fileRevision === undefined
        ? {}
        : { fileRevision: paddockResult.value.fileRevision }),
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

/**
 * A URL for the user's action on `resource` (play, save, copy, open): a Paddock resource's lease,
 * held until this opens again or the component goes away, or a server URL minted afresh.
 */
export function useAssetUrlOpener(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  signing?: PaddockSigning,
): () => Promise<string | null> {
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const mintServerUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    reportFailure: false,
    refresh: true,
  });
  const opener = usePaddockResourceOpener();
  const canReadAgentFiles = useAgentFilesAccess(
    resource !== null && isPaddockResource(resource) ? environmentId : null,
  ).canReadFiles;
  return async () => {
    if (environmentId === null || resource === null) return null;
    return openActionUrl({
      environmentId,
      resource,
      signing,
      canReadAgentFiles,
      opener,
      mintServerUrl: async () => {
        if (httpBaseUrl === null) return null;
        const result = await mintServerUrl({ environmentId, input: { resource } });
        if (result._tag === "Failure") throw squashAtomCommandFailure(result);
        return resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
      },
    });
  };
}

export function useAssetUrls(
  environmentId: EnvironmentId,
  resources: ReadonlyArray<AssetResource>,
): ReadonlyArray<string | null> {
  const preparedConnection = usePreparedConnection(environmentId);
  const { canReadFiles } = useFilesystemReadAccess(environmentId);
  const paddockAccess = useAgentFilesAccess(environmentId);
  const readable = (resource: AssetResource): resource is PaddockAttachmentResource =>
    isPaddockResource(resource) &&
    resource._tag === "attachment" &&
    canReadPaddockResource(resource, paddockAccess.canReadFiles);
  const paddockUrls = useAtomValue(
    usePaddockResources().views(environmentId, resources.filter(readable)),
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
