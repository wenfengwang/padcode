import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
} from "@t3tools/client-runtime/state/presentation";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import {
  agentConnectionPhaseAtom,
  agentEntryAtom,
  agentEnvironmentIdsAtom,
  agentListAtom,
} from "./agents";
import { environmentCapabilityAtom } from "./environmentCapabilities";
import { agentHarnessesAtom } from "./paddockSessions";
import { serverEnvironment } from "./server";
import { createThreadListEnvironmentsAtom } from "./thread-list-environments";
import { userSnoozePresetsAtom } from "./userSettings";

export const environmentPresentations = createEnvironmentPresentationAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: serverEnvironment.configValueAtom,
  agents: { agentListAtom, agentEntryAtom, agentConnectionPhaseAtom },
});

export const { connectedEnvironmentIdsAtom } = createEnvironmentSummaryAtoms({
  environmentIdsAtom: environmentPresentations.environmentIdsAtom,
  presentationAtom: environmentPresentations.presentationAtom,
});

export const threadListEnvironmentsAtom = createThreadListEnvironmentsAtom(
  agentEnvironmentIdsAtom,
  agentHarnessesAtom,
  environmentCapabilityAtom,
  userSnoozePresetsAtom,
);

const EMPTY_ENVIRONMENT_PRESENTATION_ATOM = Atom.make<EnvironmentPresentation | null>(null).pipe(
  Atom.withLabel("mobile-environment-presentation:empty"),
);

export function useEnvironmentPresentation(environmentId: EnvironmentId | null) {
  const agents = useAtomValue(agentListAtom);
  const presentation = useAtomValue(
    environmentId === null
      ? EMPTY_ENVIRONMENT_PRESENTATION_ATOM
      : environmentPresentations.presentationAtom(environmentId),
  );
  return {
    isReady: agents.isReady,
    presentation,
  };
}
