import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { canUpgradeAgent } from "@t3tools/client-runtime/agent-template";
import type { AgentEntry } from "@t3tools/client-runtime/agents/directory";
import { agentSandboxLabel } from "@t3tools/client-runtime/agents/sandbox-status";
import { AsyncResult } from "effect/reactivity";
import { EnvironmentId } from "@t3tools/contracts";
import { T, useGT, useMessages, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useContext, useState } from "react";

import {
  agentCommands,
  agentConfigAtom,
  agentDirectoryAtom,
  agentSandboxStatusAtom,
  agentSecretsAtom,
  padcodeTemplateAtom,
  runAgentCommand,
} from "../../state/agents";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
import { Button, type ButtonSize, type ButtonVariant } from "../ui/button";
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
import { ServerMembersDialog } from "./ServerMembersDialog";
import { AgentConfigDialog } from "./AgentConfigDialog";
import { useScratchProject } from "../../hooks/useScratchProject";
import { serverScopeKey } from "../../sidebarProjectGrouping";
import { useUiStateStore } from "../../uiStateStore";
import { apiFailureMessage, toastApiError } from "./apiFeedback";
import { EnvironmentRow } from "./EnvironmentRow";
import { SettingsRow } from "./settingsLayout";

export function AddAgentDialog({
  size = "xs",
  variant = "outline",
}: {
  readonly size?: ButtonSize;
  readonly variant?: ButtonVariant;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const canSave = !saving && name.trim() !== "";

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    try {
      await runAgentCommand(registry, agentCommands.create, { name });
      setOpen(false);
      setName("");
    } catch (cause) {
      toastApiError(gt`Could not create server`, cause);
    }
    setSaving(false);
  };

  return (
    <>
      <Button size={size} variant={variant} onClick={() => setOpen(true)}>
        <PlusIcon className={size === "xs" ? "size-3" : "size-4"} aria-hidden />
        <T>New server</T>
      </Button>
      <Dialog open={open} onOpenChange={(next) => !saving && setOpen(next)}>
        <DialogPopup className="max-w-md">
          <form
            className="flex min-h-0 flex-col"
            onSubmit={(event) => {
              event.preventDefault();
              void save();
            }}
          >
            <DialogHeader>
              <DialogTitle>
                <T>New server</T>
              </DialogTitle>
            </DialogHeader>
            <DialogPanel>
              <div className="grid gap-1.5">
                <Label htmlFor="agent-name">
                  <T>Name</T>
                </Label>
                <Input
                  id="agent-name"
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
              <DialogClose render={<Button type="button" variant="outline" disabled={saving} />}>
                <T>Cancel</T>
              </DialogClose>
              <Button type="submit" disabled={!canSave}>
                {saving ? <Spinner size="sm" /> : null}
                {saving ? gt`Adding…` : gt`Add`}
              </Button>
            </DialogFooter>
          </form>
        </DialogPopup>
      </Dialog>
    </>
  );
}

function DeleteAgentButton({
  agent,
  label,
}: {
  readonly agent: AgentEntry["agent"];
  readonly label: string;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const confirm = async () => {
    setDeleting(true);
    try {
      await runAgentCommand(registry, agentCommands.remove, {
        environmentId: EnvironmentId.make(agent.id),
      });
      setOpen(false);
    } catch (cause) {
      toastApiError(gt`Could not delete server`, cause);
    }
    setDeleting(false);
  };
  return (
    <>
      <Button
        size="xs"
        variant="ghost-destructive"
        aria-label={gt`Delete ${{ label }}`}
        onClick={() => setOpen(true)}
      >
        <T>Delete</T>
      </Button>
      <AlertDialog open={open} onOpenChange={(next) => !deleting && setOpen(next)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Delete <Var>{label}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>
                The server, its sandbox, its files and all of its sessions are deleted. This cannot
                be undone.
              </T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={deleting} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="destructive" disabled={deleting} onClick={() => void confirm()}>
              {deleting ? <Spinner size="sm" /> : null}
              <T>Delete server</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function RenameAgentDialog({
  agentId,
  label,
  onClose,
}: {
  readonly agentId: string;
  readonly label: string;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [name, setName] = useState(label);
  const [saving, setSaving] = useState(false);
  const canSave = !saving && name.trim() !== "";

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    try {
      await runAgentCommand(registry, agentCommands.rename, {
        environmentId: EnvironmentId.make(agentId),
        name,
      });
      onClose();
    } catch (cause) {
      toastApiError(gt`Could not rename server`, cause);
    }
    setSaving(false);
  };

  return (
    <Dialog open onOpenChange={(open) => !open && !saving && onClose()}>
      <DialogPopup className="max-w-md">
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <DialogHeader>
            <DialogTitle>
              <T>Rename server</T>
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="grid gap-1.5">
              <Label htmlFor="agent-rename">
                <T>Name</T>
              </Label>
              <Input
                id="agent-rename"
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
            <DialogClose render={<Button type="button" variant="outline" disabled={saving} />}>
              <T>Cancel</T>
            </DialogClose>
            <Button type="submit" disabled={!canSave}>
              {saving ? gt`Saving…` : gt`Save`}
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function AgentSettingsRow({
  agent,
  label,
  upgradable,
}: {
  readonly agent: AgentEntry["agent"];
  readonly label: string;
  readonly upgradable: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const environmentId = EnvironmentId.make(agent.id);
  const sandbox = useAtomValue(agentSandboxStatusAtom(environmentId));
  const { startScratchThread } = useScratchProject();
  const [renaming, setRenaming] = useState(false);
  const [members, setMembers] = useState(false);
  const [configuring, setConfiguring] = useState(false);
  const [upgrading, setUpgrading] = useState(false);

  const upgrade = async () => {
    setUpgrading(true);
    try {
      await runAgentCommand(registry, agentCommands.upgrade, {
        environmentId: EnvironmentId.make(agent.id),
      });
      registry.refresh(agentConfigAtom(agent.id));
      registry.refresh(agentSecretsAtom(agent.id));
    } catch (cause) {
      toastApiError(gt`Could not upgrade ${{ label }}`, cause);
    }
    setUpgrading(false);
  };

  const version = agent.template === null ? null : agent.template.version;
  return (
    <EnvironmentRow
      kind="cloud"
      label={
        <button
          type="button"
          className="max-w-full cursor-pointer truncate hover:underline"
          id={serverScopeKey(environmentId)}
          aria-label={gt`New session on ${{ project: label }}`}
          onClick={() => {
            useUiStateStore.getState().setSidebarProjectScopeKeys([serverScopeKey(environmentId)]);
            void startScratchThread(environmentId);
          }}
        >
          {label}
        </button>
      }
      subtitle={
        <span data-testid="agent-row-subtitle">
          {version === null ? gt`No template` : gt`Template v${{ version }}`}
          {sandbox === null ? null : ` · ${agentSandboxLabel(sandbox, m).text}`}
        </span>
      }
      detail={
        agent.role === "owner" ? (
          <div className="mt-1 flex flex-wrap gap-1">
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Members of ${{ name: label }}`}
              onClick={() => setMembers(true)}
            >{gt`Members`}</Button>
            {members ? (
              <ServerMembersDialog
                agentId={agent.id}
                label={label}
                onClose={() => setMembers(false)}
              />
            ) : null}
            {upgradable ? (
              <Button
                size="xs"
                variant="outline"
                disabled={upgrading}
                onClick={() => void upgrade()}
                aria-label={gt`Upgrade ${{ label }}`}
              >
                {upgrading ? <Spinner size="sm" /> : null}
                {upgrading ? gt`Upgrading…` : gt`Upgrade`}
              </Button>
            ) : null}
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Configure ${{ label }}`}
              onClick={() => setConfiguring(true)}
            >
              <T>Configure</T>
            </Button>
            <Button
              size="xs"
              variant="ghost"
              aria-label={gt`Rename ${{ label }}`}
              onClick={() => setRenaming(true)}
            >
              <T>Rename</T>
            </Button>
            <DeleteAgentButton agent={agent} label={label} />
            {renaming ? (
              <RenameAgentDialog
                agentId={agent.id}
                label={label}
                onClose={() => setRenaming(false)}
              />
            ) : null}
            {configuring ? (
              <AgentConfigDialog
                agentId={agent.id}
                label={label}
                onClose={() => setConfiguring(false)}
              />
            ) : null}
          </div>
        ) : null
      }
    />
  );
}

export function AgentEnvironmentRows() {
  const gt = useGT();
  const agentsResult = useAtomValue(agentDirectoryAtom);
  const template = AsyncResult.getOrElse(useAtomValue(padcodeTemplateAtom), () => null);
  const error = apiFailureMessage(agentsResult);
  if (error !== null) {
    return <SettingsRow title={gt`Could not load servers`} description={error} />;
  }
  if (!AsyncResult.isSuccess(agentsResult)) {
    return <SettingsRow title={gt`Loading servers…`} />;
  }
  if (agentsResult.value.length === 0) {
    return (
      <SettingsRow
        title={gt`No servers yet`}
        description={gt`Create a server to start your first session.`}
      />
    );
  }
  return agentsResult.value.map(({ agent, displayName }) => (
    <AgentSettingsRow
      key={agent.id}
      agent={agent}
      label={displayName}
      upgradable={canUpgradeAgent(agent, template)}
    />
  ));
}
