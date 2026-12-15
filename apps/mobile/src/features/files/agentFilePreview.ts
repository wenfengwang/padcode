import { useAtomValue } from "@effect/atom-react";
import { agentParentPath } from "@t3tools/client-runtime/agent-files";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { readFilePreviewResponse } from "@t3tools/client-runtime/file-preview";
import type {
  PaddockResourceError,
  PaddockResourceUrl,
} from "@t3tools/client-runtime/state/paddock-resource-urls";
import { backgroundRead } from "@t3tools/client-runtime/state/paddock-sandbox";
import type { EnvironmentId } from "@t3tools/contracts";
import { FILE_TEXT_PREVIEW_MAX_BYTES } from "@t3tools/shared/filePreview";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";

import { readPaddockClient } from "../../state/paddockClient";
import { paddockResourceUrls } from "../../state/paddockResourceUrls";
import { sandboxActivity } from "../../state/sandboxActivity";

export class AgentFileReadError extends Schema.TaggedError<AgentFileReadError>()(
  "AgentFileReadError",
  {
    message: Schema.String,
    cause: Schema.Defect(),
  },
) {}

export const agentFileReadError = (cause: unknown) =>
  new AgentFileReadError({
    message: errorDisplayMessage(cause, m) ?? m(msg("Could not read this file.")),
    cause,
  });

export const MOBILE_PREVIEW_COPY_MAX_BYTES = 512 * 1024 * 1024;

const decodedTextFamily = Atom.family((key: string) => {
  const [environmentId, path] = JSON.parse(key) as [EnvironmentId, string, number];
  return Atom.make((get) =>
    backgroundRead(
      sandboxActivity,
      get,
      environmentId,
      `agent-file-decoded-text:${key}`,
      Effect.tryPromise({
        try: async (signal) =>
          readFilePreviewResponse(
            {
              ok: true,
              body: (await readPaddockClient()
                .agent(environmentId)
                .files.readStream(
                  path,
                  { range: { start: 0, end: FILE_TEXT_PREVIEW_MAX_BYTES } },
                  { signal },
                )) as ReadableStream<Uint8Array<ArrayBuffer>>,
            },
            signal,
          ),
        catch: agentFileReadError,
      }),
    ),
  ).pipe(Atom.withLabel(`agent-file-decoded-text:${key}`));
});

const noFileCopy = Atom.make(AsyncResult.initial<PaddockResourceUrl, PaddockResourceError>()).pipe(
  Atom.withLabel("agent-file-copy:none"),
);
const noDecodedText = Atom.make(
  AsyncResult.initial<{ readonly text: string; readonly truncated: boolean }, AgentFileReadError>(),
).pipe(Atom.withLabel("agent-file-decoded-text:none"));

interface AgentFileTarget {
  readonly environmentId: EnvironmentId | null;
  readonly path: string | null;
  readonly revision: number;
}

function targetKey(target: AgentFileTarget): string | null {
  return target.environmentId === null || target.path === null
    ? null
    : JSON.stringify([target.environmentId, target.path, target.revision]);
}

export function useAgentFileCopy(target: AgentFileTarget) {
  const result = useAtomValue(
    target.environmentId === null || target.path === null
      ? noFileCopy
      : paddockResourceUrls.urlAtom(
          target.environmentId,
          {
            _tag: "draft-workspace-file",
            cwd: agentParentPath(target.path),
            path: target.path.slice(target.path.lastIndexOf("/") + 1),
          },
          String(target.revision),
        ),
  );
  return {
    uri: AsyncResult.isSuccess(result) ? result.value.url : null,
    failed: AsyncResult.isFailure(result),
  };
}

export function useAgentFileDecodedText(target: AgentFileTarget) {
  const key = targetKey(target);
  return useAtomValue(key === null ? noDecodedText : decodedTextFamily(key));
}
