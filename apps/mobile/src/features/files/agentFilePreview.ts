import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { readFilePreviewResponse } from "@t3tools/client-runtime/file-preview";
import { backgroundRead } from "@t3tools/client-runtime/state/paddock-sandbox";
import type { EnvironmentId } from "@t3tools/contracts";
import { FILE_TEXT_PREVIEW_MAX_BYTES } from "@t3tools/shared/filePreview";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react-native";

import { m } from "../../i18n/messages";

import {
  type AttachmentPreviewFile,
  writeStreamedAttachmentFile,
} from "../../lib/attachmentDownload";
import { readPaddockClient } from "../../state/paddockClient";
import { sandboxActivity } from "../../state/sandboxActivity";
import { basename } from "./filePath";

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

const copies = new Map<string, AttachmentPreviewFile>();

async function copyAgentFile(environmentId: EnvironmentId, path: string, signal: AbortSignal) {
  const stream = await readPaddockClient()
    .agent(environmentId)
    .files.readStream(path, {}, { signal });
  const copy = await writeStreamedAttachmentFile({
    stream,
    attachment: { name: basename(path), mimeType: "application/octet-stream" },
  });
  if (signal.aborted) {
    copy.dispose();
    throw signal.reason;
  }
  const key = JSON.stringify([environmentId, path]);
  copies.get(key)?.dispose();
  copies.set(key, copy);
  return copy.uri;
}

const fileCopyFamily = Atom.family((key: string) => {
  const [environmentId, path] = JSON.parse(key) as [EnvironmentId, string, number];
  return Atom.make((get) =>
    backgroundRead(
      sandboxActivity,
      get,
      environmentId,
      `agent-file-copy:${key}`,
      Effect.tryPromise({
        try: (signal) => copyAgentFile(environmentId, path, signal),
        catch: agentFileReadError,
      }),
    ),
  ).pipe(Atom.withLabel(`agent-file-copy:${key}`));
});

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

const noFileCopy = Atom.make(AsyncResult.initial<string, AgentFileReadError>()).pipe(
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
  const key = targetKey(target);
  const result = useAtomValue(key === null ? noFileCopy : fileCopyFamily(key));
  return {
    uri: AsyncResult.isSuccess(result) ? result.value : null,
    failed: AsyncResult.isFailure(result),
  };
}

export function useAgentFileDecodedText(target: AgentFileTarget) {
  const key = targetKey(target);
  return useAtomValue(key === null ? noDecodedText : decodedTextFamily(key));
}
