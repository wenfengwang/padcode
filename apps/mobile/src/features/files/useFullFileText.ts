import type { EnvironmentId } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { checkFileContent } from "@t3tools/client-runtime/agent-files";
import { backgroundRead } from "@t3tools/client-runtime/state/paddock-sandbox";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import { readPaddockClient } from "../../state/paddockClient";
import { sandboxActivity } from "../../state/sandboxActivity";
import { agentFileReadError } from "./agentFilePreview";

// Whole-file reads past this stay on the 1 MB preview; a phone lays out every source row.
export const MOBILE_FULL_FILE_MAX_BYTES = 8 * 1024 * 1024;

const fullFileTextAtom = Atom.family((key: string) => {
  const [environmentId, path] = JSON.parse(key) as [EnvironmentId, string, string];
  return Atom.make((get) =>
    backgroundRead(
      sandboxActivity,
      get,
      environmentId,
      `full-file-text:${key}`,
      Effect.tryPromise({
        try: async (signal) => {
          const content = await readPaddockClient()
            .agent(environmentId)
            .files.read(
              path,
              { range: { start: 0, end: MOBILE_FULL_FILE_MAX_BYTES - 1 } },
              { signal },
            );
          checkFileContent(content);
          // The file can grow after the preview read; past the cap it stays on the preview.
          return content.size > content.data.byteLength
            ? null
            : new TextDecoder().decode(content.data);
        },
        catch: agentFileReadError,
      }),
    ),
  ).pipe(Atom.withLabel(`full-file-text:${key}`));
});

const noFullFileTextAtom = Atom.make(AsyncResult.success(null));

/**
 * Reads a sandbox file's full text past the 1 MB preview with one range read; null while
 * loading, after a failure, or when disabled. A new `revision` reads it again.
 */
export function useFullFileText(input: {
  readonly environmentId: EnvironmentId | null;
  readonly absolutePath: string | null;
  readonly revision: string;
}): string | null {
  const result = useAtomValue(
    input.environmentId === null || input.absolutePath === null
      ? noFullFileTextAtom
      : fullFileTextAtom(JSON.stringify([input.environmentId, input.absolutePath, input.revision])),
  );
  // The caller keeps showing the 1 MB preview and its partial-file notice.
  return AsyncResult.isSuccess(result) ? result.value : null;
}
