import { useAtomValue } from "@effect/atom-react";
import type { LiveFacts, Model } from "@paddockai/client";
import { AGENT_WORKSPACE_PATH } from "@t3tools/client-runtime/agent-files";
import { PADCODE_HARNESS, paddockProvider } from "@t3tools/client-runtime/paddock-session-config";
import {
  DEFAULT_SERVER_SETTINGS,
  type EnvironmentId,
  type ServerConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { useEffect } from "react";

import { m } from "../i18n/messages";
import { fetchModels, toPadcodeApiError } from "../padcodeApi";
import { agentEnvironmentsAtom } from "./agents";
import { appAtomRegistry } from "./atom-registry";
import { readPaddockClient } from "./paddockClient";
import { PADDOCK_MAX_ATTACHMENT_BYTES } from "./paddockSend";

interface HarnessModels {
  readonly models: ReadonlyArray<Model>;
  readonly checkedAt: string;
}

const harnessModelsAtom = Atom.family((harness: string) =>
  Atom.make(
    Effect.tryPromise({ try: () => fetchModels(harness), catch: toPadcodeApiError }).pipe(
      Effect.map((models): HarnessModels => ({ models, checkedAt: new Date().toISOString() })),
    ),
  ).pipe(Atom.setIdleTTL(5 * 60_000), Atom.withLabel(`mobile-paddock-models:${harness}`)),
);

/** A session's last read live facts (`ses.live()`): model, effort, slash commands, skills. */
const sessionLiveFactsAtom = Atom.family((sessionId: string) =>
  Atom.make<LiveFacts | null>(null).pipe(
    Atom.keepAlive,
    Atom.withLabel(`mobile-paddock-live:${sessionId}`),
  ),
);

const liveReads = new Set<string>();

/** Reads the session's live facts again; null while its sandbox sleeps keeps the last read. */
export async function refreshSessionLiveFacts(sessionId: string): Promise<void> {
  if (liveReads.has(sessionId)) return;
  liveReads.add(sessionId);
  const facts = await readPaddockClient()
    .session(sessionId)
    .live()
    .catch(() => null);
  liveReads.delete(sessionId);
  if (facts !== null) appAtomRegistry.set(sessionLiveFactsAtom(sessionId), facts);
}

/**
 * An agent as the environment config the composer reads: its harness's models (Padcode API) and
 * the session's slash commands and skills (`ses.live()`). Attachments go with the send itself,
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
  readonly harness: string;
  readonly sessionId: string;
}): ServerConfig {
  const { sessionId } = input;
  const models = useAtomValue(harnessModelsAtom(input.harness));
  const live = useAtomValue(sessionLiveFactsAtom(sessionId));
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reads the session's slash commands and skills once per open
  useEffect(() => {
    void refreshSessionLiveFacts(sessionId);
  }, [sessionId]);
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
