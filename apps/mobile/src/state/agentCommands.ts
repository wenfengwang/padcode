import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react-native";

import * as Dialog from "../components/ui/Dialog";
import { m } from "../i18n/messages";
import {
  createAgent,
  deleteAgent,
  type PadcodeApiError,
  renameAgent,
  toPadcodeApiError,
} from "../padcodeApi";
import { refreshAgents } from "./agents";

export function promptNewAgent(): void {
  Dialog.prompt({
    title: m(msg("New agent")),
    initialValue: "",
    confirmText: m(msg("Add")),
    onConfirm: (value) => {
      const name = value.trim();
      if (name === "") return;
      createAgent(name).then(refreshAgents, (cause: unknown) =>
        Dialog.alert(m(msg("Could not add agent")), toPadcodeApiError(cause).message),
      );
    },
  });
}

export async function renameAgentTo(
  agentId: EnvironmentId,
  currentName: string,
  name: string,
): Promise<AtomCommandResult<void, PadcodeApiError>> {
  if (name === "" || name === currentName) return AsyncResult.success(undefined);
  try {
    await renameAgent(agentId, name);
  } catch (cause) {
    return AsyncResult.failure(Cause.fail(toPadcodeApiError(cause)));
  }
  refreshAgents();
  return AsyncResult.success(undefined);
}

export function confirmDeleteAgent(
  agentId: EnvironmentId,
  name: string,
  onDeleted?: () => void,
): void {
  Dialog.confirm({
    title: m(msg`Delete ${{ label: name }}?`),
    message: m(
      msg(
        "The agent, its sandbox, its files and all of its threads are deleted. This cannot be undone.",
      ),
    ),
    confirmText: m(msg("Delete agent")),
    destructive: true,
    onConfirm: () => {
      deleteAgent(agentId).then(
        () => {
          refreshAgents();
          onDeleted?.();
        },
        (cause: unknown) => {
          refreshAgents();
          const error = toPadcodeApiError(cause);
          if (error.status === 404) onDeleted?.();
          else Dialog.alert(m(msg("Could not delete agent")), error.message);
        },
      );
    },
  });
}
