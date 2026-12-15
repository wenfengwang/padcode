import { useAtomValue } from "@effect/atom-react";
import type { Harness, Model } from "@paddockai/client";
import { useLive } from "@paddockai/react";
import { PADCODE_HARNESS, paddockProvider } from "@t3tools/client-runtime/paddock-session-config";
import { toPaddockSessionError } from "@t3tools/client-runtime/paddock-thread-commands";
import { agentServerConfig } from "@t3tools/client-runtime/agents/capabilities";
import type { EnvironmentId, ServerConfig } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import { m } from "../i18n/messages";
import { agentDirectoryAtom, appVersion } from "./agents";
import { readPaddockClient } from "./paddockClient";

interface HarnessModels {
  readonly models: ReadonlyArray<Model>;
  readonly checkedAt: string;
}

const harnessModelsFamily = Atom.family((key: string) => {
  const [agentId, harness] = JSON.parse(key) as [EnvironmentId, Harness];
  return Atom.make(
    Effect.tryPromise({
      try: () => readPaddockClient().agent(agentId).models({ harness }).all(),
      catch: toPaddockSessionError,
    }).pipe(
      Effect.map((models): HarnessModels => ({ models, checkedAt: new Date().toISOString() })),
    ),
  ).pipe(Atom.setIdleTTL(5 * 60_000), Atom.withLabel(`mobile-paddock-models:${key}`));
});

export function harnessModelsAtom(agentId: EnvironmentId, harness: Harness) {
  return harnessModelsFamily(JSON.stringify([agentId, harness]));
}

export function usePaddockServerConfig(input: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly harness: Harness;
  readonly sessionId: string;
  readonly sessionModel: string | null;
}): ServerConfig {
  const models = useAtomValue(harnessModelsAtom(input.environmentId, input.harness));
  const live = useLive(input.sessionId)?.facts ?? null;
  const listed = AsyncResult.isSuccess(models) ? models.value : null;
  return agentServerConfig({
    agent: { environmentId: input.environmentId, machineLabel: input.label },
    version: appVersion,
    providers: [
      paddockProvider(
        {
          harness: input.harness,
          models: listed?.models ?? [],
          live,
          sessionModel: input.sessionModel,
          checkedAt: listed?.checkedAt ?? new Date(0).toISOString(),
        },
        m,
      ),
    ],
  });
}

/** Each agent as the environment config a new thread's composer reads: the template harness's models. */
const agentServerConfigsAtom = Atom.make((get): ReadonlyMap<EnvironmentId, ServerConfig> => {
  const agents = get(agentDirectoryAtom);
  if (!AsyncResult.isSuccess(agents)) return new Map();
  return new Map(
    agents.value.map((agent) => {
      const { environmentId } = agent;
      const models = get(harnessModelsAtom(environmentId, PADCODE_HARNESS));
      const listed = AsyncResult.isSuccess(models) ? models.value : null;
      const providers = [
        paddockProvider(
          {
            harness: PADCODE_HARNESS,
            models: listed?.models ?? [],
            live: null,
            checkedAt: listed?.checkedAt ?? new Date(0).toISOString(),
          },
          m,
        ),
      ];
      return [environmentId, agentServerConfig({ agent, providers, version: appVersion })];
    }),
  );
}).pipe(Atom.withLabel("mobile-agent-server-configs"));

export function useAgentServerConfigs(): ReadonlyMap<EnvironmentId, ServerConfig> {
  return useAtomValue(agentServerConfigsAtom);
}
