import { useAtomValue } from "@effect/atom-react";
import {
  type AgentCapabilities,
  createEnvironmentCapabilities,
} from "@t3tools/client-runtime/agents/capabilities";
import type { EnvironmentId } from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { environmentCatalog } from "../connection/catalog";
import { agentCapabilitiesAtom } from "./agents";

export const environmentCapabilityAtom = createEnvironmentCapabilities({
  agentCapabilitiesAtom,
  t3CatalogAtom: environmentCatalog.catalogValueAtom,
  label: "mobile-environment-capability",
});

const UNKNOWN = Atom.make(false);

export function useEnvironmentCapability(
  environmentId: EnvironmentId | null,
  capability: keyof AgentCapabilities,
): boolean {
  return useAtomValue(
    environmentId === null ? UNKNOWN : environmentCapabilityAtom(environmentId, capability),
  );
}
