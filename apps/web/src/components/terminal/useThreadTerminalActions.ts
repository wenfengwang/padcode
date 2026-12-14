import { type ScopedThreadRef } from "@t3tools/contracts";
import { nextTerminalId } from "@t3tools/shared/terminalLabels";
import { useStableCallback } from "../../hooks/useStableCallback";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { useSessionCwd } from "../../state/paddockSessions";
import { terminalEnvironment } from "../../state/terminal";
import { useKnownTerminalSessions } from "../../state/terminalSessions";
import { useAtomCommand } from "../../state/use-atom-command";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../../terminalUiStateStore";
import { closingTerminalIds, holdTerminalIdWhileClosing } from "./closingTerminals";

/** Where a new terminal starts; a null cwd is the thread's working directory. */
export interface TerminalLaunchLocation {
  readonly cwd: string | null;
}

/** Allocate terminal ids and launch locations centrally so all surfaces share one view of sessions. */
export function useThreadTerminalActions(threadRef: ScopedThreadRef | null) {
  const openTerminalCommand = useAtomCommand(terminalEnvironment.open, "terminal open");
  const writeTerminal = useAtomCommand(terminalEnvironment.write, "terminal write");
  const closeTerminalCommand = useAtomCommand(terminalEnvironment.close, "terminal close");
  const sessionCwd = useSessionCwd(threadRef);
  const knownSessions = useKnownTerminalSessions({
    environmentId: threadRef?.environmentId ?? null,
    threadId: threadRef?.threadId ?? null,
  });
  const drawerTerminalIds = useTerminalUiStateStore(
    (state) => selectThreadTerminalUiState(state.terminalUiStateByThreadKey, threadRef).terminalIds,
  );
  const panelSurfaces = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, threadRef).surfaces,
  );

  const allocateTerminalId = () =>
    nextTerminalId([
      ...(knownSessions ?? []).map((session) => session.target.terminalId),
      ...drawerTerminalIds,
      ...panelSurfaces.flatMap((surface) =>
        surface.kind === "terminal" ? surface.terminalIds : [],
      ),
      ...(threadRef ? closingTerminalIds(threadRef) : []),
    ]);

  /** The open starts before place mounts the destination, so its attach waits for the launch. */
  const launchTerminal = (input: {
    readonly place: (terminalId: string) => void;
    readonly terminalId?: string;
    readonly location?: TerminalLaunchLocation | null;
    readonly extraEnv?: Record<string, string>;
    readonly size?: { readonly cols: number; readonly rows: number };
  }) => {
    if (!threadRef) return null;
    const terminalId = input.terminalId ?? allocateTerminalId();
    const result = openTerminalCommand({
      environmentId: threadRef.environmentId,
      input: {
        threadId: threadRef.threadId,
        terminalId,
        cwd: input.location?.cwd ?? sessionCwd,
        ...(input.extraEnv ? { env: input.extraEnv } : {}),
        ...input.size,
      },
    });
    input.place(terminalId);
    return { terminalId, result };
  };

  /** Closes the terminal and kills its process. */
  const closeTerminalSession = (terminalId: string, target = threadRef) => {
    if (!target) return;
    void holdTerminalIdWhileClosing(target, terminalId, async () => {
      await closeTerminalCommand({
        environmentId: target.environmentId,
        input: { threadId: target.threadId, terminalId },
      });
    });
  };

  const writeToTerminal = (terminalId: string, data: string) => {
    if (!threadRef) return null;
    return writeTerminal({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, terminalId, data },
    });
  };

  return {
    allocateTerminalId: useStableCallback(allocateTerminalId),
    launchTerminal: useStableCallback(launchTerminal),
    closeTerminalSession: useStableCallback(closeTerminalSession),
    writeToTerminal: useStableCallback(writeToTerminal),
  };
}
