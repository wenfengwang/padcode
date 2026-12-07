import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, Machine } from "@t3tools/contracts";
import { PencilIcon, PlusIcon, Trash2Icon } from "lucide-react";
import { T, useGT } from "gt-react";
import { useState } from "react";

import { m } from "~/i18n/messages";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { machineEnvironment, useMachines } from "~/state/machines";
import { useAtomCommand } from "~/state/use-atom-command";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogClose,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

function reportFailure(
  result: AtomCommandResult<unknown, unknown>,
  title: string,
  fallback: string,
): boolean {
  if (result._tag !== "Failure") return false;
  if (!isAtomCommandInterrupted(result)) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title,
        description: thrownErrorMessage(squashAtomCommandFailure(result), m) ?? fallback,
      }),
    );
  }
  return true;
}

// The popup unmounts when closed, so each open starts from the current name.
function RenameMachineForm(props: {
  environmentId: EnvironmentId;
  machine: Machine;
  onDone: () => void;
}) {
  const gt = useGT();
  const [name, setName] = useState(props.machine.name);
  const [saving, setSaving] = useState(false);
  const rename = useAtomCommand(machineEnvironment.rename, { reportFailure: false });
  const canSave = !saving && name.trim() !== "";

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    const result = await rename({
      environmentId: props.environmentId,
      input: { machineId: props.machine.id, name: name.trim() },
    });
    setSaving(false);
    if (reportFailure(result, gt`Could not rename machine`, gt`The name was not saved.`)) return;
    props.onDone();
  };

  return (
    <form
      className="flex min-h-0 flex-col"
      onSubmit={(event) => {
        event.preventDefault();
        void save();
      }}
    >
      <DialogHeader>
        <DialogTitle>
          <T>Rename machine</T>
        </DialogTitle>
      </DialogHeader>
      <DialogPanel>
        <div className="grid gap-1.5">
          <Label htmlFor="machine-name">
            <T>Name</T>
          </Label>
          <Input
            id="machine-name"
            value={name}
            maxLength={64}
            onChange={(event) => setName(event.target.value)}
            disabled={saving}
            required
            autoFocus
          />
        </div>
      </DialogPanel>
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>
          <T>Cancel</T>
        </DialogClose>
        <Button type="submit" disabled={!canSave}>
          {saving ? gt`Saving…` : gt`Save`}
        </Button>
      </DialogFooter>
    </form>
  );
}

/** Padcode: the user's machines (sandboxes), to add, rename and delete. */
export function MachinesSettings() {
  const gt = useGT();
  const environmentId = usePrimaryEnvironmentId();
  const { hasMachines, machines, isPending, error } = useMachines(environmentId);
  const create = useAtomCommand(machineEnvironment.create, { reportFailure: false });
  const remove = useAtomCommand(machineEnvironment.remove, { reportFailure: false });
  const [creating, setCreating] = useState(false);
  const [renaming, setRenaming] = useState<Machine | null>(null);
  const [deleting, setDeleting] = useState<Machine | null>(null);
  const [deletePending, setDeletePending] = useState(false);

  if (environmentId === null || !hasMachines) return null;

  const addMachine = async () => {
    setCreating(true);
    const result = await create({ environmentId, input: {} });
    setCreating(false);
    reportFailure(result, gt`Failed to add machine`, gt`An error occurred.`);
  };

  const confirmDelete = async () => {
    if (deleting === null) return;
    setDeletePending(true);
    const result = await remove({ environmentId, input: { machineId: deleting.id } });
    setDeletePending(false);
    if (reportFailure(result, gt`Could not delete machine`, gt`An error occurred.`)) return;
    setDeleting(null);
  };

  return (
    <SettingsSection
      title={gt`Machines`}
      icon={<EnvironmentMachineIcon aria-hidden kind="server" className="size-4" />}
      headerAction={
        <Button size="xs" variant="outline" disabled={creating} onClick={() => void addMachine()}>
          {creating ? <Spinner size="sm" /> : <PlusIcon />}
          <T>Add machine</T>
        </Button>
      }
    >
      {machines.length === 0 ? (
        <SettingsRow title={error ?? (isPending ? gt`Loading machines…` : gt`No machines yet.`)} />
      ) : (
        machines.map((machine) => (
          <SettingsRow
            key={machine.id}
            title={machine.name}
            description={gt`Workspaces on this machine share its sandbox and files.`}
            control={
              <div className="flex items-center gap-1">
                <Button
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Rename ${machine.name}`}
                  onClick={() => setRenaming(machine)}
                >
                  <PencilIcon />
                </Button>
                <Button
                  size="icon-xs"
                  variant="ghost-destructive"
                  aria-label={gt`Delete ${machine.name}`}
                  onClick={() => setDeleting(machine)}
                >
                  <Trash2Icon />
                </Button>
              </div>
            }
          />
        ))
      )}
      <Dialog
        open={renaming !== null}
        onOpenChange={(open) => {
          if (!open) setRenaming(null);
        }}
      >
        <DialogPopup className="max-w-md">
          {renaming ? (
            <RenameMachineForm
              environmentId={environmentId}
              machine={renaming}
              onDone={() => setRenaming(null)}
            />
          ) : null}
        </DialogPopup>
      </Dialog>
      <AlertDialog
        open={deleting !== null}
        onOpenChange={(open) => {
          if (!open && !deletePending) setDeleting(null);
        }}
      >
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>{gt`Delete ${deleting?.name ?? ""}?`}</AlertDialogTitle>
            <AlertDialogDescription>
              {gt`This destroys the machine's sandbox and every file in it. Workspaces and threads on this machine stop working. This cannot be undone.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose
              disabled={deletePending}
              render={<Button variant="outline" disabled={deletePending} />}
            >
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              disabled={deletePending}
              onClick={() => void confirmDelete()}
            >
              {deletePending && <Spinner size="sm" />}
              {deletePending ? gt`Deleting…` : gt`Delete machine`}
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </SettingsSection>
  );
}
