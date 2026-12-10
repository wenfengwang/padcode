import { useAtomValue } from "@effect/atom-react";
import type { Harness, Model } from "@paddockai/client";
import { useLive } from "@paddockai/react";
import { AGENT_WORKSPACE_PATH } from "@t3tools/client-runtime/agent-files";
import { PADCODE_HARNESS, paddockProvider } from "@t3tools/client-runtime/paddock-session-config";
import { toPaddockSessionError } from "@t3tools/client-runtime/paddock-thread-commands";
import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";

import { m } from "../i18n/messages";
import { agentEnvironmentsAtom } from "./agents";
import { readPaddockClient } from "./paddockClient";
import { PADDOCK_MAX_ATTACHMENT_BYTES } from "./paddockSend";

interface HarnessModels {
  readonly models: ReadonlyArray<Model>;
  readonly checkedAt: string;
}

/** A harness's models: every agent of the user's project reads the project's catalog, so the first one's. */
const harnessModelsAtom = Atom.family((harness: Harness) =>
  Atom.make((get) => {
    const agents = get(agentEnvironmentsAtom);
    const agent = AsyncResult.isSuccess(agents) ? agents.value[0] : undefined;
    return agent === undefined
      ? Effect.succeed<HarnessModels>({ models: [], checkedAt: new Date(0).toISOString() })
      : Effect.tryPromise({
          try: () => readPaddockClient().agent(agent.environmentId).models({ harness }).all(),
          catch: toPaddockSessionError,
        }).pipe(
          Effect.map((models): HarnessModels => ({ models, checkedAt: new Date().toISOString() })),
        );
  }).pipe(Atom.setIdleTTL(5 * 60_000), Atom.withLabel(`mobile-paddock-models:${harness}`)),
);

/**
 * An agent as the environment config the composer reads: its harness's models (`agent.models()`)
 * and the session's slash commands and skills (its live facts). Attachments go with the send itself,
 * so no upload capability is advertised.
 */
export function paddockServerConfig(input: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly providers: ReadonlyArray<ServerProvider>;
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
    settings: DEFAULT_SERVER_SETTINGS,
  };
}

export function usePaddockServerConfig(input: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly harness: Harness;
  readonly sessionId: string;
}): ServerConfig {
  const models = useAtomValue(harnessModelsAtom(input.harness));
  const live = useLive(input.sessionId)?.facts ?? null;
  const listed = AsyncResult.isSuccess(models) ? models.value : null;
  return paddockServerConfig({
    environmentId: input.environmentId,
    label: input.label,
    providers: [
      paddockProvider(
        {
          harness: input.harness,
          models: listed?.models ?? [],
          live,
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
  const models = get(harnessModelsAtom(PADCODE_HARNESS));
  if (!AsyncResult.isSuccess(agents)) return new Map();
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
  return new Map(
    agents.value.map(({ environmentId, label }) => [
      environmentId,
      paddockServerConfig({ environmentId, label, providers }),
    ]),
  );
}).pipe(Atom.withLabel("mobile-agent-server-configs"));

export function useAgentServerConfigs(): ReadonlyMap<EnvironmentId, ServerConfig> {
  return useAtomValue(agentServerConfigsAtom);
}
