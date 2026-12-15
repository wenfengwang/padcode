import { useAtomMount, useAtomSubscribe, useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import {
  assetUrlStateFromResult,
  blockedAssetUrlState,
  createAssetEnvironmentAtoms,
  EMPTY_ASSET_URL_ATOM,
  makeRevisionedAssetUrlFamily,
} from "@t3tools/client-runtime/state/assets";
import { createPaddockProjectFavicons } from "@t3tools/client-runtime/state/paddock-project-favicons";
import {
  canReadPaddockResource,
  isGitHubMediaResource,
  isPaddockResource,
  isResolvableResource,
  openActionUrl,
  type PaddockResource,
  type PaddockResourceError,
  type PaddockResourceUrl,
  type PaddockSigning,
} from "@t3tools/client-runtime/state/paddock-resource-urls";
import { executeAtomQuery, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { msg, useMessages } from "gt-react-native";
import { m } from "../i18n/messages";
import type { AssetResource, EnvironmentId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { Atom, AsyncResult } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import type { AgentAccess } from "@t3tools/client-runtime/agents/access";
import { connectionAtomRuntime } from "../connection/runtime";
import { projectFaviconDatabaseCache } from "../lib/projectFaviconDatabaseCache";
import { readAgentAccess, useAgentAccess } from "./agentFiles";
import { type AssetUrlState, deriveAssetUrlState } from "./asset-url-state";
import { appAtomRegistry } from "./atom-registry";
import { paddockResourceUrls, usePaddockResourceOpener } from "./paddockResourceUrls";
import { sandboxActivity } from "./sandboxActivity";
import { environmentSession, usePreparedConnection } from "./session";
import { useEnvironmentPresentation } from "./presentation";
import { useEnvironmentQuery } from "./query";
import { useAtomQueryRunner } from "./use-atom-query-runner";
import { agentGitExec } from "./vcs";

export type { AssetUrlFailureReason, AssetUrlState } from "./asset-url-state";

export const assetEnvironment = createAssetEnvironmentAtoms(connectionAtomRuntime);

export const projectFaviconUrlAtom = createPaddockProjectFavicons({
  exec: agentGitExec,
  sandbox: sandboxActivity,
  resourceUrls: paddockResourceUrls,
  imageCache: projectFaviconDatabaseCache,
  registry: appAtomRegistry,
}).urlAtom;

const revisionedAssetUrl = makeRevisionedAssetUrlFamily(assetEnvironment.createUrl);

const NEVER_EXPIRES = Number.MAX_SAFE_INTEGER;

function resourceUrlState(
  result: AsyncResult.AsyncResult<PaddockResourceUrl, PaddockResourceError>,
): AssetUrlState {
  if (AsyncResult.isFailure(result)) return { _tag: "Failure", reason: "failed" };
  if (!AsyncResult.isSuccess(result))
    return result.waiting ? { _tag: "Loading" } : { _tag: "Loading", asleep: true };
  return {
    _tag: "Success",
    url: result.value.url,
    expiresAt: result.value.expiresAt ?? NEVER_EXPIRES,
  };
}

function paddockAssetUrlState(
  access: AgentAccess,
  resource: PaddockResource,
  result: AsyncResult.AsyncResult<PaddockResourceUrl, PaddockResourceError>,
): AssetUrlState {
  if (!canReadPaddockResource(resource, access.canReadFiles)) {
    if (access.isPending) return { _tag: "Loading" };
    return {
      _tag: "Failure",
      reason: access.error === null ? "missing-file-access" : "failed",
    };
  }
  return resourceUrlState(result);
}

export interface AssetUrlView {
  readonly state: AssetUrlState;
  /** Reads this view's resource again, at its revision; as the user's action unless `wake` is false. */
  readonly retry: (options?: { readonly wake?: boolean }) => void;
}

/**
 * Pass `revision` for a host file whose bytes can change under the same path; each new
 * revision re-mints the URL so the image reloads.
 */
export function useAssetUrlState(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision?: string | null,
  signing?: PaddockSigning,
): AssetUrlView {
  const mintServerUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    refresh: true,
    reportFailure: false,
  });
  const retry = (options?: { readonly wake?: boolean }) => {
    if (environmentId === null || resource === null) return;
    if (isResolvableResource(resource))
      paddockResourceUrls.retry(environmentId, resource, {
        revision: revision ?? null,
        ...(signing === undefined ? {} : { signing }),
        ...(options?.wake === undefined ? {} : { wake: options.wake }),
      });
    else void mintServerUrl({ environmentId, input: { resource } });
  };
  return { state: useAssetUrlStateOf(environmentId, resource, revision, signing), retry };
}

function useAssetUrlStateOf(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision: string | null | undefined,
  signing: PaddockSigning | undefined,
): AssetUrlState {
  const gitHubMedia = resource !== null && isGitHubMediaResource(resource) ? resource : null;
  const paddockResource = resource !== null && isPaddockResource(resource) ? resource : null;
  const paddockAccess = useAgentAccess(paddockResource === null ? null : environmentId);
  const paddockResult = useAtomValue(
    environmentId !== null && gitHubMedia !== null
      ? paddockResourceUrls.view(environmentId, gitHubMedia)
      : paddockResource === null ||
          environmentId === null ||
          !canReadPaddockResource(paddockResource, paddockAccess.canReadFiles)
        ? EMPTY_ASSET_URL_ATOM
        : paddockResourceUrls.view(environmentId, paddockResource, revision, signing),
  );
  const t3EnvironmentId = paddockResource === null && gitHubMedia === null ? environmentId : null;
  const fileAccessSession = useEnvironmentQuery(
    t3EnvironmentId === null ? null : environmentSession.sessionStateAtom(t3EnvironmentId),
  );
  const messages = useMessages();
  const fileEnvironment = useEnvironmentPresentation(t3EnvironmentId);
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: fileEnvironment.isReady,
      connection: fileEnvironment.presentation?.connection ?? null,
      session: fileAccessSession.data,
      sessionError: fileAccessSession.error,
    },
    messages,
  );
  const blocked = blockedAssetUrlState(t3EnvironmentId === null ? null : resource, fileAccess);
  const preparedConnection = usePreparedConnection(t3EnvironmentId);
  const connectionPhase = fileEnvironment.presentation?.connection.phase ?? "available";
  const result = useAtomValue(
    blocked !== null || t3EnvironmentId === null || resource === null
      ? EMPTY_ASSET_URL_ATOM
      : revision === undefined
        ? assetEnvironment.createUrl({ environmentId: t3EnvironmentId, input: { resource } })
        : revisionedAssetUrl({ environmentId: t3EnvironmentId, input: { resource }, revision }),
  );
  if (gitHubMedia !== null) return resourceUrlState(paddockResult);
  if (paddockResource !== null)
    return paddockAssetUrlState(paddockAccess, paddockResource, paddockResult);
  const shared =
    blocked ??
    assetUrlStateFromResult(
      result,
      preparedConnection._tag === "Some" ? preparedConnection.value.httpBaseUrl : null,
    );
  return deriveAssetUrlState({
    connectionPhase,
    shared: shared._tag === "Failure" && result.waiting ? { _tag: "Loading" } : shared,
  });
}

export function useAssetUrl(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
): string | null {
  const { state } = useAssetUrlState(environmentId, resource);
  return state._tag === "Success" ? state.url : null;
}

/**
 * A URL for the user's action on `resource` (play, share, save): a Paddock resource's lease, held
 * until this opens again or the component unmounts, or a server URL minted afresh.
 */
export function useAssetUrlOpener(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  signing?: PaddockSigning,
): () => Promise<string | null> {
  const connection = usePreparedConnection(environmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const mintServerUrl = useAtomQueryRunner(assetEnvironment.createUrl, {
    refresh: true,
    reportFailure: false,
  });
  const canReadAgentFiles = useAgentAccess(
    resource !== null && isPaddockResource(resource) ? environmentId : null,
  ).canReadFiles;
  const opener = usePaddockResourceOpener();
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
        const state = assetUrlStateFromResult(
          await mintServerUrl({ environmentId, input: { resource } }),
          httpBaseUrl,
        );
        return state._tag === "Success" ? state.url : null;
      },
    });
  };
}

/** A URL its holder must `release` once done with it; a server URL holds nothing. */
export interface AssetUrlLease {
  readonly url: string;
  readonly release: () => void;
}

const HOLDS_NOTHING = () => {};

async function serverAssetUrl(
  environmentId: EnvironmentId,
  resource: AssetResource,
  signal?: AbortSignal,
): Promise<string | null> {
  const connectionAtom = environmentSession.preparedConnectionValueAtom(environmentId);
  if (appAtomRegistry.get(connectionAtom)._tag === "None") return null;
  const atom = assetEnvironment.createUrl({ environmentId, input: { resource } });
  const result = await executeAtomQuery(appAtomRegistry, atom, {
    label: atom.label?.[0] ?? "asset url",
    refresh: true,
    reportFailure: false,
    ...(signal ? { signal } : {}),
  });
  if (result._tag === "Failure") throw squashAtomCommandFailure(result);
  // A route can change while the query runs; resolve against the connection now current.
  const connection = appAtomRegistry.get(connectionAtom);
  if (connection._tag === "None") return null;
  const state = assetUrlStateFromResult(result, connection.value.httpBaseUrl);
  return state._tag === "Success" ? state.url : null;
}

/**
 * {@link useAssetUrlOpener} for tasks outside a component. Resolves null without a connection
 * and rejects with the server's error when it refuses the URL.
 */
export async function openAssetUrl(
  environmentId: EnvironmentId,
  resource: AssetResource,
  signal?: AbortSignal,
  signing?: PaddockSigning,
): Promise<AssetUrlLease | null> {
  const request = { ...(signal ? { signal } : {}), ...(signing ? { signing } : {}) };
  if (isGitHubMediaResource(resource))
    return paddockResourceUrls.open(environmentId, resource, request);
  if (isPaddockResource(resource)) {
    if (!canReadPaddockResource(resource, readAgentAccess(environmentId).canReadFiles)) return null;
    return paddockResourceUrls.open(environmentId, resource, request);
  }
  const url = await serverAssetUrl(environmentId, resource, signal);
  return url === null ? null : { url, release: HOLDS_NOTHING };
}

export interface AuthorizedAssetUrl {
  readonly url: string;
  readonly authorizedAt: number;
}

interface FreshAssetUrlKey {
  readonly environmentId: EnvironmentId | null;
  readonly resource: AssetResource;
  /** A reconnect changes the base URL, and any URL minted against the old one is unusable. */
  readonly httpBaseUrl: string | null;
  /** Bumped by Retry so a file replaced on disk is reauthorized. */
  readonly revision: number;
}

class AssetUrlUnavailableError extends Schema.TaggedError<AssetUrlUnavailableError>()(
  "AssetUrlUnavailableError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {}

// Plain-object keys compare structurally (Effect `Equal`/`Hash`).
const freshAssetUrlFamily = Atom.family((key: FreshAssetUrlKey) =>
  Atom.make(
    Effect.tryPromise({
      try: async (signal) =>
        key.environmentId === null
          ? null
          : await serverAssetUrl(key.environmentId, key.resource, signal).catch(() => null),
      catch: (cause) =>
        new AssetUrlUnavailableError({
          message: errorDisplayMessage(cause, m) ?? m(msg("The attachment is unavailable.")),
          cause,
        }),
    }).pipe(
      Effect.flatMap((url) =>
        url
          ? Effect.map(Clock.currentTimeMillis, (authorizedAt): AuthorizedAssetUrl => ({
              url,
              authorizedAt,
            }))
          : Effect.fail(
              new AssetUrlUnavailableError({
                message: m(msg("Reconnect and try again.")),
              }),
            ),
      ),
    ),
  ).pipe(Atom.withLabel("fresh-asset-url")),
);

const noFreshAssetUrl = Atom.make(
  AsyncResult.initial<AuthorizedAssetUrl, AssetUrlUnavailableError>(),
).pipe(Atom.withLabel("fresh-asset-url:none"));
const noSessionGeneration = Atom.make(0);

const paddockFreshAssetUrlFamily = Atom.family(
  (atom: Atom.Atom<AsyncResult.AsyncResult<PaddockResourceUrl, PaddockResourceError>>) =>
    Atom.make((get) =>
      AsyncResult.map(get(atom), (value): AuthorizedAssetUrl => ({
        url: value.url,
        authorizedAt: value.readAt,
      })),
    ).pipe(Atom.withLabel("fresh-asset-url:paddock")),
);

/**
 * A signed URL minted when the reader mounts, not a cached one: cached links can
 * expire while the client is suspended.
 */
export function useFreshAssetUrl(
  environmentId: EnvironmentId | null,
  resource: AssetResource | null,
  revision: number,
): {
  readonly state: AsyncResult.AsyncResult<AuthorizedAssetUrl, Error>;
  /** Reads this resource again at this revision, as the user's action. */
  readonly retry: () => void;
} {
  const paddockResource = resource !== null && isPaddockResource(resource) ? resource : null;
  const paddockAccess = useAgentAccess(paddockResource === null ? null : environmentId);
  const t3EnvironmentId = paddockResource === null ? environmentId : null;
  const connection = usePreparedConnection(t3EnvironmentId);
  const httpBaseUrl = connection._tag === "Some" ? connection.value.httpBaseUrl : null;
  const atom: Atom.Atom<AsyncResult.AsyncResult<AuthorizedAssetUrl, Error>> =
    paddockResource !== null
      ? environmentId === null ||
        !canReadPaddockResource(paddockResource, paddockAccess.canReadFiles)
        ? noFreshAssetUrl
        : paddockFreshAssetUrlFamily(
            paddockResourceUrls.view(environmentId, paddockResource, String(revision)),
          )
      : resource === null
        ? noFreshAssetUrl
        : freshAssetUrlFamily({ environmentId, resource, httpBaseUrl, revision });
  // Minting fails at once while the environment is unreachable; mint again once a new session is
  // up instead of keeping the error until Retry.
  const sessionGeneration =
    t3EnvironmentId === null
      ? noSessionGeneration
      : environmentCatalog.sessionGenerationAtom(t3EnvironmentId);
  // A listener alone does not compute the atom, so nothing would follow the connection.
  useAtomMount(sessionGeneration);
  useAtomSubscribe(sessionGeneration, () => {
    if (AsyncResult.isFailure(appAtomRegistry.get(atom))) appAtomRegistry.refresh(atom);
  });
  const retry = () => {
    if (paddockResource !== null && environmentId !== null)
      paddockResourceUrls.retry(environmentId, paddockResource, { revision: String(revision) });
    else appAtomRegistry.refresh(atom);
  };
  return { state: useAtomValue(atom), retry };
}
