import {
  type AtomCommandResult,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";
import { m } from "../i18n/messages";
import { type PadcodeApiError, toPadcodeApiError } from "../padcodeApi";
import { agentCommands } from "./agents";
import { appAtomRegistry } from "./atom-registry";

function failureMessage(result: AtomCommandResult<unknown, PadcodeApiError>): string | null {
  return result._tag === "Failure"
    ? toPadcodeApiError(squashAtomCommandFailure(result)).message
    : null;
}

export function promptNewAgent(): void {
  Dialog.prompt({
    title: m(msg("New server")),
    initialValue: "",
    confirmText: m(msg("Add")),
    onConfirm: (value) => {
      if (value.trim() === "") return;
      void runAtomCommand(
        appAtomRegistry,
        agentCommands.create,
        { name: value },
        { reportFailure: false },
      ).then((result) => {
        const message = failureMessage(result);
        if (message !== null) Dialog.alert(m(msg("Could not create server")), message);
      });
    },
  });
}

export function renameAgentTo(
  environmentId: EnvironmentId,
  name: string,
): Promise<AtomCommandResult<void, PadcodeApiError>> {
  return runAtomCommand(
    appAtomRegistry,
    agentCommands.rename,
    { environmentId, name },
    { reportFailure: false },
  );
}

export function confirmDeleteAgent(
  environmentId: EnvironmentId,
  name: string,
  onDeleted?: () => void,
): void {
  Dialog.confirm({
    title: m(msg`Delete ${{ label: name }}?`),
    message: m(
      msg("The server, its files and all its sessions will be deleted. This cannot be undone."),
    ),
    confirmText: m(msg("Delete server")),
    destructive: true,
    onConfirm: () => {
      void runAtomCommand(
        appAtomRegistry,
        agentCommands.remove,
        { environmentId },
        { reportFailure: false },
      ).then((result) => {
        const message = failureMessage(result);
        if (message === null) onDeleted?.();
        else Dialog.alert(m(msg("Could not delete server")), message);
      });
    },
  });
}
