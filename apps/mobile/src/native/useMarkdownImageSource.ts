import { resolveFilesystemReadAccess } from "@t3tools/client-runtime/state/filesystem";
import { useEnvironmentPresentation } from "../state/presentation";
import { useEnvironmentQuery } from "../state/query";
import { resolveMobileMarkdownMediaSource } from "../lib/markdownMediaSource";
import { environmentRequestHeaders } from "../lib/environmentRequestHeaders";
import { resolveAssetUrl } from "@t3tools/client-runtime/state/assets";
import {
  isPaddockFileResource,
  isPaddockResource,
} from "@t3tools/client-runtime/state/paddock-resource-urls";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { MarkdownImageSourceResolver } from "./SelectableMarkdownText.types";
import { normalizeNativeMarkdownUrl } from "../lib/markdownLinks";
import { useCallback, useContext, useEffect, useRef } from "react";
import * as Option from "effect/Option";

import { m } from "../i18n/messages";
import { WorkspaceMutationIdContext } from "../features/threads/workspaceMutationIdContext";
import { useAgentAccess } from "../state/agentFiles";
import { assetEnvironment } from "../state/assets";
import { paddockResourceUrls } from "../state/paddockResourceUrls";
import { environmentSession, usePreparedConnection } from "../state/session";
import { useAtomQueryRunner } from "../state/use-atom-query-runner";

export function useMarkdownImageSource(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId | null;
  readonly workspaceRoot: string | null;
  readonly captured?: boolean;
}): MarkdownImageSourceResolver {
  const { environmentId, threadId, workspaceRoot, captured } = props;
  const connection = usePreparedConnection(environmentId);
  const environment = useEnvironmentPresentation(environmentId);
  const connectionPhase = environment.presentation?.connection.phase;
  const session = useEnvironmentQuery(environmentSession.sessionStateAtom(environmentId));
  const fileAccess = resolveFilesystemReadAccess(
    {
      isCatalogReady: environment.isReady,
      connection: environment.presentation?.connection ?? null,
      session: session.data,
      sessionError: session.error,
    },
    m,
  );
  const httpBaseUrl = Option.isSome(connection) ? connection.value.httpBaseUrl : null;
  const createUrl = useAtomQueryRunner(assetEnvironment.createUrl, { reportFailure: false });
  const canReadAgentFiles = useAgentAccess(environmentId).canReadFiles;
  const workspaceMutationId = useContext(WorkspaceMutationIdContext);
  const held = useRef<{ readonly view: AbortController; readonly releases: Set<() => void> }>({
    view: new AbortController(),
    releases: new Set(),
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- stops waiting for, and releases, the Paddock files this text's images were read into when it unmounts
  useEffect(() => {
    const current = { view: new AbortController(), releases: new Set<() => void>() };
    held.current = current;
    return () => {
      current.view.abort(new Error("The markdown view closed."));
      for (const release of current.releases) release();
      current.releases.clear();
    };
  }, []);
  return useCallback(
    async (image) => {
      const media = resolveMobileMarkdownMediaSource(image.href, {
        threadId: threadId ?? undefined,
        workspaceRoot,
        imageEmbed: true,
      });
      if (media?.access === "direct") return { uri: normalizeNativeMarkdownUrl(media.uri) };
      if (media?.access === "environment" && isPaddockResource(media.resource)) {
        if (captured || (!canReadAgentFiles && isPaddockFileResource(media.resource)))
          throw new Error("Markdown image is unavailable");
        const { view, releases } = held.current;
        const { url, release } = await paddockResourceUrls.open(environmentId, media.resource, {
          signal: view.signal,
          wake: false,
          revision: workspaceMutationId ?? null,
        });
        if (view.signal.aborted) {
          release();
          throw view.signal.reason;
        }
        releases.add(release);
        return { uri: url };
      }
      if (
        captured ||
        !fileAccess.canReadFiles ||
        media === null ||
        media.access === "unavailable" ||
        httpBaseUrl === null ||
        connectionPhase === "offline" ||
        connectionPhase === "error" ||
        connectionPhase === "unsupported" ||
        connectionPhase === "reconnecting"
      )
        throw new Error("Markdown image is unavailable");
      const result = await createUrl({ environmentId, input: { resource: media.resource } });
      if (result._tag !== "Success") throw new Error("Could not authorize Markdown image");
      const uri = resolveAssetUrl(httpBaseUrl, result.value.relativeUrl);
      if (uri === null) throw new Error("Markdown image URL is invalid");
      const headers = environmentRequestHeaders(environmentId, uri);
      return Object.keys(headers).length === 0 ? { uri } : { uri, headers };
    },
    [
      captured,
      canReadAgentFiles,
      fileAccess.canReadFiles,
      connectionPhase,
      createUrl,
      environmentId,
      httpBaseUrl,
      threadId,
      workspaceMutationId,
      workspaceRoot,
    ],
  );
}
