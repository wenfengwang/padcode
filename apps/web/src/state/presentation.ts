import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentPresentation } from "@t3tools/client-runtime/connection";
import {
  createEnvironmentPresentationAtoms,
  createEnvironmentSummaryAtoms,
} from "@t3tools/client-runtime/state/presentation";
import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { shallow } from "zustand/shallow";

import { environmentCatalog } from "../connection/catalog";
import { agentEntryAtom, agentListAtom } from "./agents";
import { serverEnvironment } from "./server";

const presentationConfigAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const config = get(serverEnvironment.configValueAtom(environmentId));
    if (config === null) return null;
    const previous = Option.getOrNull(get.self<ServerConfig | null>());
    return previous !== null && shallow(previous, config) ? previous : config;
  }).pipe(Atom.withLabel(`web-environment-presentation-config:${environmentId}`)),
);

export const environmentPresentations = createEnvironmentPresentationAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  stateAtom: environmentCatalog.stateAtom,
  serverConfigValueAtom: presentationConfigAtom,
  agents: { agentListAtom, agentEntryAtom },
});

export const environmentSummaries = createEnvironmentSummaryAtoms({
  environmentIdsAtom: environmentPresentations.environmentIdsAtom,
  isAgentAtom: environmentPresentations.isAgentAtom,
  presentationAtom: environmentPresentations.presentationAtom,
});

const EMPTY_ENVIRONMENT_PRESENTATION_ATOM = Atom.make<EnvironmentPresentation | null>(null).pipe(
  Atom.withLabel("web-environment-presentation:empty"),
);

/** The user's agents have been read, and none of them is this environment. */
export const environmentUnreachableAtom = Atom.family((environmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    if (environmentId === null) return false;
    const agents = get(agentListAtom);
    return agents.isReady && !agents.entries.has(environmentId);
  }),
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
