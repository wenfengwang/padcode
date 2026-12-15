import type { TemplateRef } from "@paddockai/client";
import { agentCatalogProviders } from "@t3tools/client-runtime/agents/models";
import type { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import { m } from "../i18n/messages";
import { fetchPadcodeTemplate, type PadcodeApiError, toPadcodeApiError } from "../padcodeApi";
import { agentModelCatalogAtom, reloadAgentModels } from "./agents";
import { appAtomRegistry } from "./atom-registry";

export const padcodeTemplateAtom = Atom.make(
  Effect.tryPromise({ try: fetchPadcodeTemplate, catch: toPadcodeApiError }),
).pipe(Atom.withLabel("mobile-padcode-template"));

export const noTemplateAtom = Atom.make(AsyncResult.initial<TemplateRef, PadcodeApiError>()).pipe(
  Atom.withLabel("mobile-padcode-template:none"),
);

export interface AgentHarnessRow {
  readonly provider: ServerProvider;
  readonly modelCount: number | null;
}

export const agentHarnessRowsAtom = Atom.family((agentId: EnvironmentId | null) =>
  Atom.make((get) =>
    agentId === null
      ? AsyncResult.success<ReadonlyArray<AgentHarnessRow>>([])
      : AsyncResult.map(get(agentModelCatalogAtom(agentId)), (catalog) => {
          const providers = agentCatalogProviders(catalog, m);
          return catalog.harnesses.map((entry, index): AgentHarnessRow => ({
            provider: providers[index]!,
            modelCount: entry.models?.length ?? null,
          }));
        }),
  ).pipe(Atom.withLabel(`mobile-agent-harness-rows:${agentId}`)),
);

export function refreshAgentHarnesses(agentId: EnvironmentId): void {
  reloadAgentModels(appAtomRegistry, agentId);
}
