import type { ScopedProjectRef } from "@t3tools/contracts";
import { mFallback, msg, type M } from "gt-i18n";

import { AGENT_WORKSPACE_PATH } from "../agentFiles.ts";
import { scopedProjectKey } from "../environment/scoped.ts";
import type { EnvironmentProject } from "./models.ts";

export function canRemoveSavedFolder(saved: ReadonlySet<string>, ref: ScopedProjectRef) {
  return ref.projectId !== AGENT_WORKSPACE_PATH && saved.has(scopedProjectKey(ref));
}

export const folderRemovalUnavailable = (resolve: M) =>
  resolve(msg("Only saved folders other than the default can be removed."));

export function planProjectRemoval<
  Member extends Pick<EnvironmentProject, "id" | "environmentId" | "workspaceRoot"> & {
    readonly environmentLabel?: string | null;
  },
>(
  options: {
    readonly members: ReadonlyArray<Member>;
    readonly hasOtherMembers: boolean;
    readonly savedFolderKeys: ReadonlySet<string>;
  },
  resolve: M = mFallback,
) {
  const { members, hasOtherMembers, savedFolderKeys } = options;
  const title = hasOtherMembers
    ? resolve(msg("Remove saved checkout"))
    : resolve(msg("Remove saved folder"));
  if (members.length !== 1) {
    return {
      title,
      description: resolve(msg("Remove saved checkouts one at a time above.")),
      target: null,
    };
  }
  const member = members[0]!;
  const ref = { environmentId: member.environmentId, projectId: member.id };
  if (!canRemoveSavedFolder(savedFolderKeys, ref)) {
    return { title, description: folderRemovalUnavailable(resolve), target: null };
  }
  const description = resolve(
    msg("Sessions, files and folder settings are kept. Folders with sessions remain visible."),
  );
  const question = resolve(
    msg`Remove "${{ path: member.workspaceRoot }}" from saved folders on ${{ server: member.environmentLabel ?? member.environmentId }}?`,
  );
  return { title, description, target: member, confirmationMessage: `${question}\n${description}` };
}
