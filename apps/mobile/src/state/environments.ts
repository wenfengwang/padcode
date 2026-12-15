import { useAtomValue } from "@effect/atom-react";
import {
  connectionCatalogDisplayUrl,
  hasRelayRoute,
  type EnvironmentPresentation as BaseEnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import type { EnvironmentId } from "@t3tools/contracts";

import { environmentCatalog } from "../connection/catalog";
import { agentListAtom } from "./agents";
import { environmentPresentations } from "./presentation";

export interface EnvironmentPresentation extends BaseEnvironmentPresentation {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly displayUrl: string | null;
  readonly relayManaged: boolean;
}

export function projectEnvironmentPresentation(
  environmentId: EnvironmentId,
  presentation: BaseEnvironmentPresentation,
): EnvironmentPresentation {
  return {
    ...presentation,
    environmentId,
    label: presentation.entry.target.label,
    displayUrl: connectionCatalogDisplayUrl(presentation.entry),
    relayManaged: hasRelayRoute(presentation.entry),
  };
}

export function useEnvironments() {
  const agents = useAtomValue(agentListAtom);
  const networkStatus = useAtomValue(environmentCatalog.networkStatusValueAtom);
  const presentationById = useAtomValue(environmentPresentations.presentationsAtom);

  const environments = [...presentationById.entries()].map(([environmentId, presentation]) =>
    projectEnvironmentPresentation(environmentId, presentation),
  );

  return {
    isReady: agents.isReady,
    networkStatus,
    environments,
    presentationById,
  };
}

export function useConnectionEnvironments() {
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
  const presentationById = useAtomValue(environmentPresentations.presentationsAtom);
  return {
    isReady: catalog.isReady,
    environments: [...catalog.entries.keys()].flatMap((environmentId) => {
      const presentation = presentationById.get(environmentId);
      return presentation === undefined
        ? []
        : [projectEnvironmentPresentation(environmentId, presentation)];
    }),
  };
}
