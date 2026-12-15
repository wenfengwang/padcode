import {
  combineTerminalSessionState,
  EMPTY_TERMINAL_BUFFER_STATE,
  EMPTY_TERMINAL_SESSION_STATE,
  terminalOutputReplay,
  type KnownTerminalSession,
  type TerminalSessionState,
} from "@t3tools/client-runtime/state/terminal";
import { ThreadId, type EnvironmentId, type TerminalAttachInput } from "@t3tools/contracts";
import { useEffect, useMemo } from "react";

import { useAgentAccess } from "./agentFiles";
import { appAtomRegistry } from "./atom-registry";
import { useEnvironmentQuery } from "./query";
import { paddockTerminalLaunch, terminalEnvironment } from "./terminal";

type LegacyTerminalSessionState = TerminalSessionState & { readonly buffer: string };
const EMPTY_LEGACY_TERMINAL_SESSION_STATE: LegacyTerminalSessionState = {
  ...EMPTY_TERMINAL_SESSION_STATE,
  buffer: "",
};

function useFocusedTerminals(environmentId: EnvironmentId | null) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the terminal list of the agent on screen often while a terminal view reads it
  useEffect(
    () =>
      environmentId === null
        ? undefined
        : terminalEnvironment.focus(appAtomRegistry, environmentId),
    [environmentId],
  );
}

export function useAttachedTerminalSession(input: {
  readonly environmentId: EnvironmentId | null;
  readonly terminal: TerminalAttachInput | null;
  readonly materializeBuffer?: boolean;
}): LegacyTerminalSessionState {
  const { canUseTerminal: canRead } = useAgentAccess(input.environmentId);
  useFocusedTerminals(input.environmentId);
  const attach = useEnvironmentQuery(
    input.environmentId !== null && input.terminal !== null && canRead
      ? terminalEnvironment.attach({
          environmentId: input.environmentId,
          input: paddockTerminalLaunch(input.terminal),
        })
      : null,
  );
  const metadata = useEnvironmentQuery(
    input.environmentId === null || !canRead
      ? null
      : terminalEnvironment.metadata({
          environmentId: input.environmentId,
          input: null,
        }),
  );
  const output = attach.data?.output ?? EMPTY_TERMINAL_BUFFER_STATE.output;
  const materializeBuffer = input.materializeBuffer ?? true;
  // Older installed binaries are fed this as initialBuffer; clearing it would recreate their emulator.
  const buffer = materializeBuffer ? terminalOutputReplay(output) : "";

  return useMemo(() => {
    if (input.environmentId === null || input.terminal === null) {
      return EMPTY_LEGACY_TERMINAL_SESSION_STATE;
    }
    const summary =
      metadata.data?.find(
        (terminal) =>
          terminal.threadId === input.terminal?.threadId &&
          terminal.terminalId === input.terminal?.terminalId,
      ) ?? null;
    const state = {
      ...combineTerminalSessionState(summary, attach.data ?? EMPTY_TERMINAL_BUFFER_STATE),
      buffer,
    };
    return attach.error === null ? state : { ...state, error: attach.error, status: "error" };
  }, [attach.data, attach.error, buffer, input.environmentId, input.terminal, metadata.data]);
}

export function useKnownTerminalSessions(input: {
  readonly environmentId: EnvironmentId | null;
  readonly threadId: ThreadId | null;
}) {
  const { canUseTerminal: canRead } = useAgentAccess(input.environmentId);
  useFocusedTerminals(input.environmentId);
  const metadata = useEnvironmentQuery(
    input.environmentId === null || !canRead
      ? null
      : terminalEnvironment.metadata({
          environmentId: input.environmentId,
          input: null,
        }),
  );
  const sessions = useMemo((): ReadonlyArray<KnownTerminalSession> | null => {
    if (input.environmentId === null || metadata.data === null || metadata.error !== null) {
      return null;
    }
    return metadata.data
      .filter((summary) => input.threadId === null || summary.threadId === input.threadId)
      .map((summary) => ({
        target: {
          environmentId: input.environmentId!,
          threadId: ThreadId.make(summary.threadId),
          terminalId: summary.terminalId,
        },
        state: combineTerminalSessionState(summary, EMPTY_TERMINAL_BUFFER_STATE),
      }))
      .sort((left, right) =>
        left.target.terminalId.localeCompare(right.target.terminalId, undefined, {
          numeric: true,
        }),
      );
  }, [input.environmentId, input.threadId, metadata.data, metadata.error]);
  return { sessions, isPending: metadata.isPending, error: metadata.error };
}
