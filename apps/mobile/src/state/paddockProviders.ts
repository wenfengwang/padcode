import { useAtomValue } from "@effect/atom-react";
import type { Harness, Model } from "@paddockai/client";
import { useLive } from "@paddockai/react";
import { AGENT_WORKSPACE_PATH } from "@t3tools/client-runtime/agent-files";
import { PADCODE_HARNESS, paddockProvider } from "@t3tools/client-runtime/paddock-session-config";
import { toPaddockSessionError } from "@t3tools/client-runtime/paddock-thread-commands";
import {
  type EnvironmentId,
  type ServerConfig,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import { m } from "../i18n/messages";
import { agentEnvironmentsAtom } from "./agents";
import { readPaddockClient } from "./paddockClient";
import { PADDOCK_MAX_ATTACHMENT_BYTES } from "./paddockSend";
import { userModelSettingsAtom } from "./userSettings";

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

/**
 * An agent as the environment config the composer reads: its harness's models (`agent.models()`)
 * and the session's slash commands and skills (its live facts). Attachments go with the send itself,
 * so no upload capability is advertised.
 */
export function paddockServerConfig(input: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly settings: ServerSettings;
}): ServerConfig {
  return {
    environment: {
      environmentId: input.environmentId,
      label: input.label,
      platform: { os: "linux", arch: "x64" },
      serverVersion: "paddock",
      capabilities: {
        repositoryIdentity: false,
        fileAttachments: { maxUploadBytes: PADDOCK_MAX_ATTACHMENT_BYTES },
      },
    },
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "padcode",
    },
    cwd: AGENT_WORKSPACE_PATH,
    keybindingsConfigPath: AGENT_WORKSPACE_PATH,
    keybindings: [],
    issues: [],
    providers: [...input.providers],
    availableEditors: [],
    observability: {
      logsDirectoryPath: AGENT_WORKSPACE_PATH,
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings: input.settings,
  };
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
  const settings = useAtomValue(userModelSettingsAtom);
  return paddockServerConfig({
    environmentId: input.environmentId,
    label: input.label,
    settings,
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
  const agents = get(agentEnvironmentsAtom);
  if (!AsyncResult.isSuccess(agents)) return new Map();
  const settings = get(userModelSettingsAtom);
  return new Map(
    agents.value.map(({ environmentId, label }) => {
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
      return [environmentId, paddockServerConfig({ environmentId, label, providers, settings })];
    }),
  );
}).pipe(Atom.withLabel("mobile-agent-server-configs"));

export function useAgentServerConfigs(): ReadonlyMap<EnvironmentId, ServerConfig> {
  return useAtomValue(agentServerConfigsAtom);
}
