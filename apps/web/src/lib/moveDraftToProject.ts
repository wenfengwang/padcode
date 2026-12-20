import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";

import {
  composerDraftHasUserContent,
  composerTargetKey,
  type DraftId,
  useComposerDraftStore,
} from "../composerDraftStore";
import { hasActiveVoiceInput } from "../speech/voiceInputSession";
import { hasExplicitComposerModelSelection } from "./chatThreadActions";
import { trackPendingWorkspaceDefault } from "./draftWorkspaceDefaults";
import { retargetDraftWorkspace } from "./retargetDraftWorkspace";
import { seedDraftModelSelection } from "./seedDraftModelSelection";

/**
 * Moves an unsent draft with content or active dictation to `project`. For an empty draft with
 * no active dictation, the caller should open the project's own draft to avoid replacing it
 * and stranding browser tabs on it.
 */
export function moveDraftToProject(
  draftId: DraftId,
  project: Pick<EnvironmentProject, "environmentId" | "id">,
): boolean {
  const store = useComposerDraftStore.getState();
  const session = store.getDraftSession(draftId);
  if (
    session === null ||
    session.promotedTo != null ||
    (!composerDraftHasUserContent(store.getComposerDraft(draftId)) &&
      !hasExplicitComposerModelSelection(store.getComposerDraft(draftId)) &&
      !hasActiveVoiceInput(composerTargetKey(draftId)))
  ) {
    return false;
  }
  const projectRef = scopeProjectRef(project.environmentId, project.id);
  store.setProjectDraftThreadId(projectRef, draftId, {
    environmentSelection: "manual",
    loadBalancedEnvironmentId: null,
  });
  if (session.environmentId !== project.environmentId || session.projectId !== project.id) {
    const current = { envMode: session.envMode, startFromOrigin: session.startFromOrigin };
    // A send waits on this; a read stuck on a reconnecting machine falls back to no project file.
    trackPendingWorkspaceDefault(
      draftId,
      projectRef,
      current,
      retargetDraftWorkspace(session, projectRef, AbortSignal.timeout(5_000)).then((workspace) => ({
        ...current,
        ...workspace,
      })),
    );
  }
  seedDraftModelSelection(draftId, projectRef);
  return true;
}
