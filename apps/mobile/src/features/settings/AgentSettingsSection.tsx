import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { createAgent, deleteAgent, renameAgent, toPadcodeApiError } from "../../padcodeApi";
import type { AgentEntry } from "@t3tools/client-runtime/agents/directory";
import { agentDirectoryAtom, refreshAgents } from "../../state/agents";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsSection } from "./components/SettingsSection";

export function AgentSettingsSection() {
  const gt = useGT();
  const agentsResult = useAtomValue(agentDirectoryAtom);
  const agents = AsyncResult.getOrElse(agentsResult, (): ReadonlyArray<AgentEntry> => []);
  const [busyAgentId, setBusyAgentId] = useState<string | null>(null);

  const run = (agentId: string, failure: string, action: () => Promise<unknown>) => {
    setBusyAgentId(agentId);
    return action()
      .then(
        () => undefined,
        (cause: unknown) => Dialog.alert(failure, toPadcodeApiError(cause).message),
      )
      .then(() => {
        setBusyAgentId(null);
        refreshAgents();
      });
  };

  const add = () =>
    Dialog.prompt({
      title: gt`New server`,
      initialValue: "",
      confirmText: gt`Add`,
      onConfirm: (value) => {
        const name = value.trim();
        if (name === "") return;
        createAgent(name).then(refreshAgents, (cause: unknown) =>
          Dialog.alert(gt`Could not create server`, toPadcodeApiError(cause).message),
        );
      },
    });

  const rename = (entry: AgentEntry) =>
    Dialog.prompt({
      title: gt`Rename server`,
      initialValue: entry.displayName,
      confirmText: gt`Save`,
      onConfirm: (value) => {
        const name = value.trim();
        if (name === "" || name === entry.displayName) return;
        void run(entry.agent.id, gt`Could not rename server`, () =>
          renameAgent(entry.agent.id, name),
        );
      },
    });

  const remove = (entry: AgentEntry) =>
    Dialog.confirm({
      title: gt`Delete ${{ label: entry.displayName }}?`,
      message: gt`The server, its files and all its sessions will be deleted. This cannot be undone.`,
      confirmText: gt`Delete`,
      destructive: true,
      onConfirm: () =>
        void run(entry.agent.id, gt`Could not delete server`, () => deleteAgent(entry.agent.id)),
    });

  return (
    <SettingsSection title={gt`Servers`}>
      {AsyncResult.isFailure(agentsResult) ? (
        <SettingsRow icon="exclamationmark.triangle" label={gt`Could not load servers`} />
      ) : agents.length === 0 ? (
        <SettingsRow
          icon="desktopcomputer"
          label={AsyncResult.isSuccess(agentsResult) ? gt`No servers yet` : gt`Loading servers…`}
        />
      ) : (
        agents.map((entry) => (
          <SettingsRow
            key={entry.agent.id}
            icon="desktopcomputer"
            label={entry.displayName}
            disabled={busyAgentId !== null || entry.agent.role !== "owner"}
            onPress={() =>
              Dialog.alert(entry.displayName, undefined, [
                { text: gt`Rename`, onPress: () => rename(entry) },
                { text: gt`Delete`, style: "destructive", onPress: () => remove(entry) },
                { text: gt`Cancel`, style: "cancel" },
              ])
            }
          />
        ))
      )}
      <SettingsRow icon="plus" label={gt`New server`} onPress={add} />
    </SettingsSection>
  );
}
