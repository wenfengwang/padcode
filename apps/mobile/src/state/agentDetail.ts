import type { Harness, TemplateRef } from "@paddockai/client";
import { paddockProvider } from "@t3tools/client-runtime/paddock-session-config";
import { toPaddockSessionError } from "@t3tools/client-runtime/paddock-thread-commands";
import type { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import { fetchPadcodeTemplate, type PadcodeApiError, toPadcodeApiError } from "../padcodeApi";
import { appAtomRegistry } from "./atom-registry";
import { readPaddockClient } from "./paddockClient";
import { harnessModelsAtom } from "./paddockProviders";

export const padcodeTemplateAtom = Atom.make(
  Effect.tryPromise({ try: fetchPadcodeTemplate, catch: toPadcodeApiError }),
).pipe(Atom.withLabel("mobile-padcode-template"));

export const noTemplateAtom = Atom.make(AsyncResult.initial<TemplateRef, PadcodeApiError>()).pipe(
  Atom.withLabel("mobile-padcode-template:none"),
);

const agentHarnessesFamily = Atom.family((agentId: EnvironmentId) =>
  Atom.make(
    Effect.tryPromise({
      try: () => readPaddockClient().agent(agentId).harnesses(),
      catch: toPaddockSessionError,
    }).pipe(Effect.map(({ harnesses }) => harnesses.map(({ harness }) => harness as Harness))),
  ).pipe(Atom.setIdleTTL(5 * 60_000), Atom.withLabel(`mobile-agent-harness-list:${agentId}`)),
);

export interface AgentHarnessRow {
  readonly provider: ServerProvider;
  readonly modelCount: number | null;
}

export const agentHarnessRowsAtom = Atom.family((agentId: EnvironmentId | null) =>
  Atom.make((get) =>
    agentId === null
      ? AsyncResult.success<ReadonlyArray<AgentHarnessRow>>([])
      : AsyncResult.map(get(agentHarnessesFamily(agentId)), (harnesses) =>
          harnesses.map((harness): AgentHarnessRow => {
            const models = get(harnessModelsAtom(agentId, harness));
            return {
              provider: paddockProvider({
                harness,
                models: [],
                live: null,
                checkedAt: new Date(0).toISOString(),
              }),
              modelCount: AsyncResult.isSuccess(models) ? models.value.models.length : null,
            };
          }),
        ),
  ).pipe(Atom.withLabel(`mobile-agent-harness-rows:${agentId}`)),
);

export function refreshAgentHarnesses(agentId: EnvironmentId): void {
  const harnesses = appAtomRegistry.get(agentHarnessesFamily(agentId));
  if (AsyncResult.isSuccess(harnesses)) {
    for (const harness of harnesses.value) {
      appAtomRegistry.refresh(harnessModelsAtom(agentId, harness));
    }
  }
  appAtomRegistry.refresh(agentHarnessesFamily(agentId));
}
