import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import type { EnvironmentId, Machine } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { useGT } from "gt-react-native";
import { useState } from "react";

import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { m } from "../../i18n/messages";
import { machineEnvironment, useMachines } from "../../state/machines";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

function failureMessage(cause: Cause.Cause<unknown>, fallback: string): string {
  const error = Cause.squash(cause);
  return error instanceof Error ? (errorDisplayMessage(error, m) ?? error.message) : fallback;
}

/** Padcode: the machines (sandboxes) of an environment, to add, rename and delete. */
export function MachinesSection({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const { machines, isPending, error } = useMachines(environmentId);
  const create = useAtomCommand(machineEnvironment.create, { reportFailure: false });
  const rename = useAtomCommand(machineEnvironment.rename, { reportFailure: false });
  const remove = useAtomCommand(machineEnvironment.remove, { reportFailure: false });
  const [busy, setBusy] = useState<string | null>(null);

  async function run(
    key: string,
    title: string,
    action: () => Promise<AsyncResult.AsyncResult<unknown, unknown>>,
  ) {
    setBusy(key);
    const result = await action();
    setBusy(null);
    if (AsyncResult.isFailure(result)) {
      Dialog.alert(title, failureMessage(result.cause, gt`An error occurred.`));
    }
  }

  function renameMachine(machine: Machine) {
    Dialog.prompt({
      title: gt`Rename machine`,
      initialValue: machine.name,
      confirmText: gt`Save`,
      onConfirm: (value) => {
        const name = value.trim().slice(0, 64);
        if (name === "" || name === machine.name) return;
        void run(machine.id, gt`Could not rename machine`, () =>
          rename({ environmentId, input: { machineId: machine.id, name } }),
        );
      },
    });
  }

  function deleteMachine(machine: Machine) {
    Dialog.confirm({
      title: gt`Delete ${{ name: machine.name }}?`,
      message: gt`This destroys the machine's sandbox and every file in it. Workspaces and threads on this machine stop working. This cannot be undone.`,
      confirmText: gt`Delete machine`,
      destructive: true,
      onConfirm: () =>
        void run(machine.id, gt`Could not delete machine`, () =>
          remove({ environmentId, input: { machineId: machine.id } }),
        ),
    });
  }

  function openMachine(machine: Machine) {
    Dialog.alert(machine.name, gt`Workspaces on this machine share its sandbox and files.`, [
      { text: gt`Rename`, onPress: () => renameMachine(machine) },
      { text: gt`Delete`, style: "destructive", onPress: () => deleteMachine(machine) },
      { text: gt`Cancel`, style: "cancel" },
    ]);
  }

  return (
    <SettingsSection
      title={gt`Machines`}
      footer={error ?? (isPending && machines.length === 0 ? gt`Loading machines…` : undefined)}
    >
      {machines.map((machine) => (
        <ListActionRow
          key={machine.id}
          icon="server.rack"
          label={machine.name}
          loading={busy === machine.id}
          disabled={busy !== null}
          onPress={() => openMachine(machine)}
        />
      ))}
      <ListActionRow
        icon="plus"
        label={busy === "create" ? gt`Adding machine…` : gt`Add machine`}
        description={gt`A new sandbox with its own files`}
        loading={busy === "create"}
        disabled={busy !== null}
        onPress={() =>
          void run("create", gt`Failed to add machine`, () => create({ environmentId, input: {} }))
        }
      />
    </SettingsSection>
  );
}
