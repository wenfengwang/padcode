import { paddockDraftModelSelection } from "@t3tools/client-runtime/paddock-session-config";

import {
  type DraftId,
  EMPTY_COMPOSER_DRAFT_MODEL_STATE,
  deriveEffectiveComposerModelState,
  useComposerDraftModelState,
} from "../../composerDraftStore";
import { draftModelSelectionApplies } from "../../lib/chatThreadActions";
import {
  type ModelSelection,
  ProviderDriverKind,
  type ScopedThreadRef,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  NO_PROVIDER_MODEL_SELECTION,
  deriveProviderInstanceEntries,
  type ProviderInstanceEntry,
} from "../../providerInstances";
import { type UnifiedSettings } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { resolveComposerProviderSelection } from "../ChatView.logic";

const NO_PROVIDER_MODELS: ServerProvider["models"] = [];

/**
 * The provider instances the composer offers, which one is selected, and the model and options
 * the draft resolves to on it. ChatView resolves them once: the composer shows what a new session
 * is created with. An unstarted thread's pick that the agent cannot run counts as no pick.
 */
export function useComposerProviderModel(
  input: Omit<Parameters<typeof resolveComposerProviderSelection>[0], "entries"> & {
    readonly providerStatuses: ReadonlyArray<ServerProvider>;
    readonly settings: UnifiedSettings;
    readonly threadRef: ScopedThreadRef | DraftId;
    readonly threadModelSelection: ModelSelection | null | undefined;
    readonly projectModelSelection: ModelSelection | null | undefined;
    readonly threadStarted: boolean;
  },
) {
  const {
    providerStatuses,
    settings,
    threadRef,
    threadModelSelection,
    projectModelSelection,
    candidateInstanceIds,
    lockedProvider,
    lockedInstanceId,
    threadStarted,
  } = input;
  const storedModelState = useComposerDraftModelState(threadRef);
  const storedPick = storedModelState.activeProvider
    ? storedModelState.modelSelectionByProvider[storedModelState.activeProvider]
    : undefined;
  const draftModelState =
    threadStarted || paddockDraftModelSelection(providerStatuses, storedPick)
      ? storedModelState
      : EMPTY_COMPOSER_DRAFT_MODEL_STATE;
  const providerInstanceEntries: ReadonlyArray<ProviderInstanceEntry> =
    deriveProviderInstanceEntries(providerStatuses);
  const selection = resolveComposerProviderSelection({
    entries: providerInstanceEntries,
    candidateInstanceIds: [
      draftModelSelectionApplies(draftModelState, threadStarted)
        ? draftModelState.activeProvider
        : null,
      ...candidateInstanceIds,
    ],
    lockedProvider,
    lockedInstanceId,
  });
  const selectedInstanceId =
    selection.selectedProviderEntry?.instanceId ?? NO_PROVIDER_MODEL_SELECTION.instanceId;
  const selectedProvider: ProviderDriverKind =
    selection.selectedProviderEntry?.driverKind ?? selection.requestedDriverKind;
  const modelState = deriveEffectiveComposerModelState({
    draft: draftModelState,
    threadStarted,
    providers: providerStatuses,
    selectedProvider,
    selectedInstanceId,
    requestedInstanceId: selection.requestedInstanceId,
    threadModelSelection,
    projectModelSelection,
    settings,
  });
  const selectedProviderModels = selection.selectedProviderEntry?.models ?? NO_PROVIDER_MODELS;
  const picked =
    storedPick !== undefined &&
    draftModelState === storedModelState &&
    draftModelSelectionApplies(draftModelState, threadStarted);
  return {
    providerInstanceEntries,
    ...selection,
    selectedInstanceId,
    selectedProvider,
    selectedProviderModels,
    composerModelOptions: modelState.modelOptions,
    selectedModel: modelState.selectedModel,
    /** The draft's pick as the composer shows it; null without one. */
    pickedModelSelection: !picked
      ? null
      : selection.selectedProviderEntry === undefined
        ? storedPick
        : createModelSelection(
            selectedInstanceId,
            modelState.selectedModel,
            modelState.modelOptions?.[selectedInstanceId],
          ),
  };
}

export type ComposerProviderModel = ReturnType<typeof useComposerProviderModel>;
