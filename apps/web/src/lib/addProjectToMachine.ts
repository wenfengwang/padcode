import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  executeAtomQuery,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { scopedProjectKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ProjectId, ScopedProjectRef } from "@t3tools/contracts";
import { msg, plural, part, type Msg } from "gt-react";
import { create } from "zustand";

import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { projectEnvironment } from "../state/projects";
import { agentWorkspaceCommands } from "../state/workspaceCommands";

/** Matches the server's read cap: a larger file would arrive truncated. */
export const COPYABLE_FILE_MAX_BYTES = 1024 * 1024;

/** The server lists at most this many ignored files, so one pick never exceeded it. */
export const COPIED_FILES_MAX_COUNT = 200;

const DEFAULT_COPIED_FILE_NAME = /^(?:\.env(?:\..+)?|\.envrc|\.dev\.vars)$/;

/** Env files are the ignored files people almost always want on a new machine. */
export function isDefaultCopiedFile(path: string): boolean {
  const name = path.split("/").at(-1) ?? path;
  return DEFAULT_COPIED_FILE_NAME.test(name);
}

export interface AddProjectToMachineInput {
  readonly source: { readonly environmentId: EnvironmentId; readonly cwd: string };
  /** Where the source project sits below its repository root, or "". */
  readonly subdirectory: string;
  readonly target: { readonly environmentId: EnvironmentId; readonly label: string };
  readonly remoteUrl: string;
  readonly destinationPath: string;
  readonly files: ReadonlyArray<string>;
}

function failureMessage(result: Parameters<typeof squashAtomCommandFailure>[0]): string {
  const error = squashAtomCommandFailure(result);
  return thrownErrorMessage(error, m) ?? m(msg("An error occurred."));
}

export type ProjectFileCopy =
  | { readonly phase: "copying" }
  | {
      readonly phase: "failed";
      /** A `msg()`, resolved where it is shown so it follows the UI language. */
      readonly title: string | Msg;
      readonly failures: ReadonlyArray<string>;
    };

/** Ignored-file copies still owed to a cloned project, keyed by its scoped project key. */
const useFileCopies = create<{ copies: Readonly<Record<string, ProjectFileCopy>> }>(() => ({
  copies: {},
}));

function setFileCopy(key: string, copy: ProjectFileCopy | null) {
  useFileCopies.setState(({ copies }) => {
    const { [key]: _previous, ...rest } = copies;
    return { copies: copy === null ? rest : { ...rest, [key]: copy } };
  });
}

/** The composer holds sends until the copy lands, and shows a failed copy until dismissed. */
export function useProjectFileCopy(ref: ScopedProjectRef | null): ProjectFileCopy | null {
  return useFileCopies((state) => (ref ? (state.copies[scopedProjectKey(ref)] ?? null) : null));
}

export function dismissProjectFileCopy(ref: ScopedProjectRef) {
  setFileCopy(scopedProjectKey(ref), null);
}

/**
 * Clones onto another machine and relays ignored files through this client.
 * A handoff waits for setup to finish before it uses the project.
 */
export async function addProjectToMachine(
  input: AddProjectToMachineInput,
  options?: { readonly waitUntilReady: true },
): Promise<ProjectId> {
  // Read first, so the copy reflects the files as they were when the user asked.
  const reads = await Promise.all(
    input.files.map(async (relativePath) => {
      const result = await executeAtomQuery(
        appAtomRegistry,
        projectEnvironment.readFile({
          environmentId: input.source.environmentId,
          input: { cwd: input.source.cwd, relativePath },
        }),
        { label: "Read file to copy", reportFailure: false, refresh: true },
      );
      if (result._tag === "Failure") return { relativePath, error: failureMessage(result) };
      if (result.value.truncated) return { relativePath, error: m(msg("Too large to copy.")) };
      return { relativePath, contents: result.value.contents };
    }),
  );

  const cloned = await runAtomCommand(
    appAtomRegistry,
    agentWorkspaceCommands.clone,
    {
      environmentId: input.target.environmentId,
      remoteUrl: input.remoteUrl,
      folder: input.destinationPath,
    },
    { label: "Add project to machine", reportFailure: false },
  );
  if (cloned._tag === "Failure") throw new Error(failureMessage(cloned));
  const projectId = cloned.value;
  if (reads.length === 0) return projectId;
  const copyKey = scopedProjectKey({ environmentId: input.target.environmentId, projectId });
  setFileCopy(copyKey, { phase: "copying" });

  const finish = async () => {
    const failed: Array<string> = [];
    for (const read of reads) {
      if (!("contents" in read)) {
        failed.push(`${read.relativePath}: ${read.error}`);
        continue;
      }
      const written = await runAtomCommand(
        appAtomRegistry,
        projectEnvironment.writeFile,
        {
          environmentId: input.target.environmentId,
          input: {
            cwd: projectId,
            relativePath: input.subdirectory
              ? `${input.subdirectory}/${read.relativePath}`
              : read.relativePath,
            contents: read.contents,
          },
        },
        { label: "Copy file to machine", reportFailure: false },
      );
      if (written._tag === "Failure")
        failed.push(`${read.relativePath}: ${failureMessage(written)}`);
    }
    setFileCopy(
      copyKey,
      failed.length === 0
        ? null
        : {
            phase: "failed",
            title: msg`Could not copy ${plural(
              { count: failed.length },
              {
                one: part`${{ count: failed.length }} file`,
                other: part`${{ count: failed.length }} files`,
              },
            )} to ${{ target: input.target.label }}`,
            failures: failed,
          },
    );
    if (options && failed.length > 0) throw new Error(failed.join("\n"));
  };
  if (options) await finish();
  else void finish();
  return projectId;
}
