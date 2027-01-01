import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { SecretInfo } from "@paddockai/client";
import { AsyncResult } from "effect/reactivity";
import { T, useGT, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { useState } from "react";

import { deleteAgentSecret, setAgentSecret } from "../../padcodeApi";
import { agentDirectoryAtom, agentSecretsAtom } from "../../state/agents";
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
import { apiFailureMessage, toastApiError } from "./apiFeedback";
import { SecretInput } from "./SecretInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";

function SetSecretDialog({
  agentId,
  label,
  existing,
  onClose,
  onSaved,
}: {
  readonly agentId: string;
  readonly label: string;
  readonly existing: SecretInfo | null;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const [name, setName] = useState(existing?.name ?? "");
  const [value, setValue] = useState("");
  const [hosts, setHosts] = useState(() =>
    (existing?.hosts ?? []).map((host) => host.host).join(", "),
  );
  const [saving, setSaving] = useState(false);
  const canSave = !saving && name.trim() !== "" && value !== "";

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    const hostNames = hosts
      .split(",")
      .map((host) => host.trim())
      .filter((host) => host !== "");
    const previous = new Map((existing?.hosts ?? []).map((host) => [host.host, host]));
    try {
      await setAgentSecret(agentId, name.trim(), {
        value,
        ...(hostNames.length > 0
          ? { hosts: hostNames.map((host) => previous.get(host) ?? { host }) }
          : {}),
      });
      onSaved();
      onClose();
    } catch (cause) {
      toastApiError(gt`Could not save the secret`, cause);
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
              {existing === null ? gt`Add secret to ${{ label }}` : gt`Replace ${{ name }}`}
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="grid gap-3">
              <div className="grid gap-1.5">
                <Label htmlFor="agent-secret-name">
                  <T>Name</T>
                </Label>
                <Input
                  id="agent-secret-name"
                  value={name}
                  disabled={existing !== null || saving}
                  onChange={(event) => setName(event.target.value)}
                  placeholder={gt`API_TOKEN`}
                  required
                  autoFocus={existing === null}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="agent-secret-value">
                  <T>Value</T>
                </Label>
                <SecretInput
                  id="agent-secret-value"
                  value={value}
                  disabled={saving}
                  onChange={(event) => setValue(event.target.value)}
                  autoFocus={existing !== null}
                />
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="agent-secret-hosts">
                  <T>Hosts (optional)</T>
                </Label>
                <Input
                  id="agent-secret-hosts"
                  value={hosts}
                  disabled={saving}
                  onChange={(event) => setHosts(event.target.value)}
                  placeholder={gt`api.example.com, uploads.example.com`}
                />
                <p className="text-xs text-muted-foreground">
                  <T>
                    Without hosts, the agent can read this value. With hosts, E2B sandboxes show the
                    agent only a placeholder. In other sandboxes, the agent can still read it.
                  </T>
                </p>
              </div>
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" disabled={saving} />}>
              <T>Cancel</T>
            </DialogClose>
            <Button type="submit" disabled={!canSave}>
              {saving ? <Spinner size="sm" /> : null}
              <T>Save secret</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function DeleteSecretButton({
  agentId,
  secret,
  onDeleted,
}: {
  readonly agentId: string;
  readonly secret: SecretInfo;
  readonly onDeleted: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const confirm = async () => {
    setDeleting(true);
    try {
      await deleteAgentSecret(agentId, secret.name);
      setOpen(false);
      onDeleted();
    } catch (cause) {
      toastApiError(gt`Could not delete the secret`, cause);
    }
    setDeleting(false);
  };
  return (
    <>
      <Button
        size="xs"
        variant="ghost-destructive"
        aria-label={gt`Delete ${{ name: secret.name }}`}
        onClick={() => setOpen(true)}
      >
        <T>Delete</T>
      </Button>
      <AlertDialog open={open} onOpenChange={(next) => !deleting && setOpen(next)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Delete <Var>{secret.name}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>New commands in the server's sandbox no longer see it.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={deleting} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="destructive" disabled={deleting} onClick={() => void confirm()}>
              <T>Delete secret</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function AgentSecretsSection({
  agentId,
  label,
}: {
  readonly agentId: string;
  readonly label: string;
}) {
  const gt = useGT();
  const result = useAtomValue(agentSecretsAtom(agentId));
  const refresh = useAtomRefresh(agentSecretsAtom(agentId));
  const [dialog, setDialog] = useState<{ readonly existing: SecretInfo | null } | null>(null);
  const error = apiFailureMessage(result);
  return (
    <SettingsSection
      title={label}
      headerAction={
        <Button size="xs" variant="outline" onClick={() => setDialog({ existing: null })}>
          <PlusIcon className="size-3" aria-hidden />
          <T>Add secret</T>
        </Button>
      }
    >
      {error !== null ? (
        <SettingsRow title={gt`Could not load secrets`} description={error} />
      ) : !AsyncResult.isSuccess(result) ? (
        <SettingsRow title={gt`Loading secrets…`} />
      ) : result.value.length === 0 ? (
        <SettingsRow title={gt`No secrets`} />
      ) : (
        result.value.map((secret) => (
          <SettingsRow
            key={secret.name}
            title={<span className="font-mono">{secret.name}</span>}
            description={
              secret.hosts === null || secret.hosts.length === 0
                ? gt`Environment variable`
                : secret.hosts.map((host) => host.host).join(", ")
            }
            control={
              <div className="flex items-center gap-1">
                <Button
                  size="xs"
                  variant="ghost"
                  aria-label={gt`Replace ${{ name: secret.name }}`}
                  onClick={() => setDialog({ existing: secret })}
                >
                  <T>Replace</T>
                </Button>
                <DeleteSecretButton agentId={agentId} secret={secret} onDeleted={refresh} />
              </div>
            }
          />
        ))
      )}
      {dialog !== null ? (
        <SetSecretDialog
          agentId={agentId}
          label={label}
          existing={dialog.existing}
          onClose={() => setDialog(null)}
          onSaved={refresh}
        />
      ) : null}
    </SettingsSection>
  );
}

/** Every agent's secrets, or only `agentId`'s. */
export function AgentSecretsSettings({ agentId }: { readonly agentId?: string } = {}) {
  const gt = useGT();
  const agentsResult = useAtomValue(agentDirectoryAtom);
  const error = apiFailureMessage(agentsResult);
  if (error !== null) {
    return (
      <SettingsSection title={gt`Server secrets`}>
        <SettingsRow title={gt`Could not load servers`} description={error} />
      </SettingsSection>
    );
  }
  if (!AsyncResult.isSuccess(agentsResult)) {
    return (
      <SettingsSection title={gt`Server secrets`}>
        <SettingsRow title={gt`Loading servers…`} />
      </SettingsSection>
    );
  }
  if (agentsResult.value.length === 0) {
    return (
      <SettingsSection title={gt`Server secrets`}>
        <SettingsRow
          title={gt`No servers yet`}
          description={gt`Create a server in Settings → Servers to add secrets.`}
        />
      </SettingsSection>
    );
  }
  const owned = agentsResult.value.filter(
    ({ agent }) => agent.role === "owner" && (agentId === undefined || agent.id === agentId),
  );
  if (agentId !== undefined && owned.length === 0) {
    return (
      <SettingsSection title={gt`Server secrets`}>
        <SettingsRow title={gt`Only the server owner can manage this server.`} />
      </SettingsSection>
    );
  }
  if (owned.length === 0) return null;
  return (
    <>
      <p className="px-3 text-sm text-muted-foreground sm:px-4">
        <T>
          Values are never shown again after you save them. The agent can read a secret unless it is
          bound to hosts and the sandbox provider keeps it outside the sandbox.
        </T>
      </p>
      {owned.map(({ agent, displayName }) => (
        <AgentSecretsSection key={agent.id} agentId={agent.id} label={displayName} />
      ))}
    </>
  );
}
