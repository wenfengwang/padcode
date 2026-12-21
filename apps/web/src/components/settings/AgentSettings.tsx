import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { canUpgradeAgent } from "@t3tools/client-runtime/agent-template";
import type { AgentEntry } from "@t3tools/client-runtime/agents/directory";
import { agentSandboxLabel } from "@t3tools/client-runtime/agents/sandbox-status";
import {
  sandboxProviderCopy,
  sandboxProviderRefusal,
  type SandboxProviders,
  useSandboxProviders,
} from "@t3tools/client-runtime/padcode-servers";
import type { SandboxProviderOption } from "@t3tools/padcode-api/contract/agents";
import { AsyncResult } from "effect/reactivity";
import { part, plural, T, useGT, useMessages, Var } from "gt-react";
import {
  CheckIcon,
  Link2Icon,
  MoonIcon,
  PencilIcon,
  PlusIcon,
  SquarePenIcon,
  Trash2Icon,
  UsersRoundIcon,
  XIcon,
} from "lucide-react";
import { type FormEvent, type ReactNode, useContext, useId, useRef, useState } from "react";

import { useScratchProject } from "../../hooks/useScratchProject";
import { cn } from "../../lib/utils";
import { type PadcodeApiError, padcodeServers, toPadcodeApiError } from "../../padcodeApi";
import { serverScopeKey } from "../../sidebarProjectGrouping";
import {
  agentCommands,
  agentConfigAtom,
  agentDirectoryAtom,
  agentSandboxStatusAtom,
  agentScopeAtom,
  agentSecretsAtom,
  padcodeTemplateAtom,
  runAgentCommand,
} from "../../state/agents";
import { padcodeAccountSignal, padcodeUserIdAtom } from "../../state/padcodeAuth";
import { Badge } from "../ui/badge";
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
import {
  Select,
  SelectGroup,
  SelectGroupLabel,
  SelectItem,
  SelectPopup,
  SelectTrigger,
  SelectValue,
} from "../ui/select";
import { Separator } from "../ui/separator";
import { Spinner } from "../ui/spinner";
import { ServerConfiguration } from "./AgentConfigDialog";
import { apiFailureMessage, toastApiError } from "./apiFeedback";
import { ServerMark } from "./ServerMark";
import { JoinServerSettings, ServerMembersSection } from "./ServerMembersDialog";
import { useServerSettingsNavigation } from "./serverSettingsNavigation";
import {
  SettingsPageContainer,
  SettingsRow,
  SettingsSearchTarget,
  useSettingsSearchTarget,
} from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

/** The create form's state. Mount it with the form, keyed by the account, so it reads its own list. */
function useCreateServer(onCreated: (id: string) => void, onSaving?: (saving: boolean) => void) {
  const m = useMessages();
  const registry = useContext(RegistryContext);
  const sandbox = useSandboxProviders(padcodeServers);
  const [name, setName] = useState("");
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<PadcodeApiError | null>(null);
  const provider = sandbox.selected;
  const canSave = !saving && name.trim() !== "" && provider !== null;
  const refusal = failure === null ? null : sandboxProviderRefusal(failure.code, m);
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSave || provider === null) return;
    const account = padcodeAccountSignal();
    setSaving(true);
    onSaving?.(true);
    setFailure(null);
    try {
      const id = await runAgentCommand(registry, agentCommands.create, {
        name,
        sandboxProvider: provider.id,
      });
      if (!account?.aborted) {
        setName("");
        onCreated(id);
      }
    } catch (cause) {
      if (!account?.aborted) {
        const error = toPadcodeApiError(cause);
        setFailure(error);
        if (sandboxProviderRefusal(error.code) !== null) sandbox.reload();
      }
    }
    setSaving(false);
    onSaving?.(false);
  };
  const input = {
    value: name,
    onValueChange: setName,
    maxLength: 64,
    disabled: saving,
    required: true,
    autoFocus: true,
    autoComplete: "off",
    spellCheck: false,
  };
  const field = {
    sandbox,
    disabled: saving,
    refusal,
    onSelect: (id: string) => {
      sandbox.select(id);
      setFailure(null);
    },
  };
  return { input, field, failure: refusal === null ? failure : null, submit, canSave, saving };
}

function SandboxProviderName({
  provider,
  listed,
  className,
}: {
  readonly provider: SandboxProviderOption;
  readonly listed: ReadonlyArray<SandboxProviderOption>;
  readonly className?: string;
}) {
  const m = useMessages();
  const ambiguous =
    provider.id !== provider.name &&
    listed.some(({ id, name }) => id !== provider.id && name === provider.name);
  return (
    <span className={cn("flex min-w-0 flex-1 items-center gap-2", className)}>
      <span className="flex min-w-0 flex-1 items-center gap-1.5">
        <span className="min-w-0 truncate">{provider.name}</span>
        {ambiguous ? (
          <span className="min-w-0 truncate text-xs text-muted-foreground">{provider.id}</span>
        ) : null}
      </span>
      {provider.inUse ? (
        <Badge variant="neutral" size="compact">
          {m(sandboxProviderCopy.inUse)}
        </Badge>
      ) : provider.default ? (
        <Badge variant="info" size="compact">
          {m(sandboxProviderCopy.default)}
        </Badge>
      ) : null}
    </span>
  );
}

function SandboxProviderItem({
  provider,
  listed,
  checked,
}: {
  readonly provider: SandboxProviderOption;
  readonly listed: ReadonlyArray<SandboxProviderOption>;
  readonly checked: boolean;
}) {
  return (
    <SelectItem value={provider.id} disabled={provider.inUse} className="min-h-9 sm:min-h-8.5">
      <span className="flex min-w-0 items-center gap-2 pe-5.25">
        <span className="flex w-3.5 shrink-0 justify-center">
          {checked ? <CheckIcon className="size-3.5 text-primary" aria-hidden /> : null}
        </span>
        <SandboxProviderName provider={provider} listed={listed} />
      </span>
    </SelectItem>
  );
}

/** The select and its notes, laid out by the form's own field grid under the form's label. */
function SandboxProviderSelect({
  id,
  size,
  sandbox,
  disabled,
  refusal,
  onSelect,
}: {
  readonly id: string;
  readonly size: "default" | "lg";
  readonly sandbox: SandboxProviders;
  readonly disabled: boolean;
  readonly refusal: string | null;
  readonly onSelect: (id: string) => void;
}) {
  const m = useMessages();
  const noteId = useId();
  const { providers, inUse, selected, status } = sandbox;
  const listed = [...providers, ...inUse];
  const missing =
    status === "error"
      ? m(sandboxProviderCopy.loadFailed)
      : status === "ready" && listed.length === 0
        ? m(sandboxProviderCopy.empty)
        : null;
  return (
    <>
      <Select
        value={selected?.id ?? null}
        disabled={disabled || listed.length === 0}
        onValueChange={(value) => {
          if (value !== null) onSelect(value);
        }}
      >
        <SelectTrigger
          id={id}
          size={size}
          aria-busy={status === "loading"}
          aria-invalid={missing === null && refusal !== null}
          aria-describedby={(missing ?? refusal) ? noteId : undefined}
          icon={status === "loading" ? <Spinner size="sm" tone="muted" /> : undefined}
        >
          <SelectValue placeholder={m(sandboxProviderCopy.placeholder)}>
            {selected ? (
              <SandboxProviderName provider={selected} listed={listed} className="pe-1" />
            ) : null}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup
          alignItemWithTrigger={false}
          opaque
          className="w-[calc(var(--anchor-width)-2px)] max-w-[calc(var(--available-width)-2px)]"
        >
          {providers.map((provider) => (
            <SandboxProviderItem
              key={provider.id}
              provider={provider}
              listed={listed}
              checked={provider.id === selected?.id}
            />
          ))}
          {inUse.length > 0 ? (
            <>
              {providers.length > 0 ? (
                <div aria-hidden className="mx-2 my-1">
                  <Separator />
                </div>
              ) : null}
              <SelectGroup>
                <SelectGroupLabel>
                  <span className="ms-5.5">{m(sandboxProviderCopy.notAvailable)}</span>
                </SelectGroupLabel>
                {inUse.map((provider) => (
                  <SandboxProviderItem
                    key={provider.id}
                    provider={provider}
                    listed={listed}
                    checked={false}
                  />
                ))}
              </SelectGroup>
            </>
          ) : null}
        </SelectPopup>
      </Select>
      {missing !== null ? (
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
          <p
            id={noteId}
            role={status === "error" ? "alert" : undefined}
            className="text-sm text-muted-foreground"
          >
            {missing}
          </p>
          <Button size="xs" variant="outline" onClick={sandbox.reload}>
            {m(sandboxProviderCopy.retry)}
          </Button>
        </div>
      ) : refusal !== null ? (
        <p id={noteId} role="alert" className="text-sm text-destructive">
          {refusal}
        </p>
      ) : null}
    </>
  );
}

function CreateFailure({
  failure,
  className,
}: {
  readonly failure: PadcodeApiError | null;
  readonly className?: string;
}) {
  const gt = useGT();
  if (failure === null) return null;
  return (
    <div role="alert" className={cn("text-sm wrap-anywhere", className)}>
      <p className="font-medium text-destructive">{gt`Could not create server`}</p>
      <p className="mt-0.5 text-muted-foreground">{failure.message}</p>
    </div>
  );
}

function NewServerForm({
  onCreated,
  onSaving,
}: {
  readonly onCreated: () => void;
  readonly onSaving: (saving: boolean) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const providerId = useId();
  const { input, field, failure, submit, canSave, saving } = useCreateServer(onCreated, onSaving);
  return (
    <form className="flex min-h-0 flex-col" onSubmit={submit}>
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
          <Input id="agent-name" {...input} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor={providerId}>{m(sandboxProviderCopy.label)}</Label>
          <SandboxProviderSelect id={providerId} size="default" {...field} />
        </div>
        <CreateFailure failure={failure} />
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
  );
}

function NewServerDialog({
  size,
  variant,
}: {
  readonly size: ButtonSize;
  readonly variant: ButtonVariant;
}) {
  const [open, setOpen] = useState(false);
  const [opened, setOpened] = useState(0);
  const [saving, setSaving] = useState(false);
  return (
    <>
      <Button
        size={size}
        variant={variant}
        onClick={() => {
          setOpened(opened + 1);
          setOpen(true);
        }}
      >
        <PlusIcon className={size === "xs" ? "size-3" : "size-4"} aria-hidden />
        <T>New server</T>
      </Button>
      <Dialog open={open} onOpenChange={(next) => !saving && setOpen(next)}>
        <DialogPopup className="max-w-md">
          <NewServerForm key={opened} onCreated={() => setOpen(false)} onSaving={setSaving} />
        </DialogPopup>
      </Dialog>
    </>
  );
}

/** Each opening mounts a fresh form, and another account gets another dialog. */
export function AddAgentDialog({
  size = "xs",
  variant = "outline",
}: {
  readonly size?: ButtonSize;
  readonly variant?: ButtonVariant;
}) {
  const userId = useAtomValue(padcodeUserIdAtom);
  return <NewServerDialog key={userId} size={size} variant={variant} />;
}

function MemberCount({ count }: { count: number | undefined }) {
  const gt = useGT();
  if (count === undefined) return null;
  return (
    <span className="flex shrink-0 items-center gap-1.5 text-xs leading-4.5 whitespace-nowrap text-muted-foreground">
      <UsersRoundIcon className="size-3.5" strokeWidth={1.8} aria-hidden />
      {gt`${plural({ count }, { one: part`${{ count }} member`, other: part`${{ count }} members` })}`}
    </span>
  );
}

function NewServerSettings({
  onCancel,
  onCreated,
}: {
  onCancel: () => void;
  onCreated: (id: string) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const providerId = useId();
  const { input, field, failure, submit, canSave, saving } = useCreateServer(onCreated);
  const name = input.value.trim();
  return (
    <form onSubmit={submit} className="w-full max-w-[530px] pt-px">
      <h2 className="text-lg leading-6.5 font-semibold tracking-tight">
        <T>New server</T>
      </h2>
      <label className="mt-7 grid gap-2 text-sm font-medium">
        <T>Server name</T>
        <Input {...input} size="lg" placeholder={gt`Enter a name`} />
      </label>
      <div className="mt-5 grid gap-2">
        <label htmlFor={providerId} className="text-sm font-medium">
          {m(sandboxProviderCopy.label)}
        </label>
        <SandboxProviderSelect id={providerId} size="lg" {...field} />
      </div>
      {name ? (
        <div className="mt-6 flex items-center gap-3">
          <ServerMark name={name} />
          <h3 className="me-auto truncate text-sm font-semibold">{name}</h3>
          <MemberCount count={1} />
        </div>
      ) : null}
      <CreateFailure failure={failure} className="mt-6" />
      <div className="mt-6 flex justify-end gap-1.5">
        <Button variant="ghost" size="sm" disabled={saving} onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button type="submit" size="sm" disabled={!canSave}>
          {saving ? <Spinner size="sm" /> : null}
          <T>Create server</T>
        </Button>
      </div>
    </form>
  );
}

function ServerCard({ entry, onOpen }: { entry: AgentEntry; onOpen: (id: string) => void }) {
  const m = useMessages();
  const metaId = useId();
  const { agent, displayName, environmentId } = entry;
  const id = serverScopeKey(environmentId);
  const targetRef = useSettingsSearchTarget<HTMLButtonElement>(id);
  const sandbox = useAtomValue(agentSandboxStatusAtom(environmentId));
  const status = sandbox === null ? null : agentSandboxLabel(sandbox, m);
  return (
    <button
      type="button"
      id={id}
      ref={targetRef}
      aria-label={displayName}
      aria-describedby={metaId}
      onClick={() => onOpen(agent.id)}
      className="flex min-w-0 cursor-pointer flex-col gap-5.25 rounded-xl border border-border/90 bg-card/60 p-4 text-start shadow-xs/2 hover:border-foreground/20 hover:bg-foreground/2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring active:bg-accent @max-[560px]/servers:gap-3.75 @max-[560px]/servers:p-3.5"
    >
      <span className="flex min-w-0 items-center gap-2.75">
        <ServerMark name={displayName} />
        <span className="truncate text-sm font-medium">{displayName}</span>
      </span>
      <span id={metaId} className="flex min-w-0 items-center justify-between gap-2">
        <MemberCount count={agent.memberCount} />
        {status ? (
          <span className="ms-auto flex min-w-0 items-center gap-1.5 text-xs leading-4.5 text-muted-foreground">
            {status.tone === "muted" ? (
              <MoonIcon
                className="size-3.5 shrink-0 text-icon-muted"
                strokeWidth={1.8}
                aria-hidden
              />
            ) : status.tone === "success" ? (
              <span className="size-1.75 shrink-0 rounded-full bg-success" aria-hidden />
            ) : null}
            <span className="truncate">{status.text}</span>
          </span>
        ) : null}
      </span>
    </button>
  );
}

function RenameServer({ entry, onClose }: { entry: AgentEntry; onClose: () => void }) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [name, setName] = useState(entry.displayName);
  const [saving, setSaving] = useState(false);
  const canSave = !saving && name.trim() !== "";
  const save = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (!canSave) return;
    const scope = registry.get(agentScopeAtom(entry.environmentId));
    setSaving(true);
    try {
      await runAgentCommand(registry, agentCommands.rename, {
        environmentId: entry.environmentId,
        name,
      });
      if (!scope?.signal.aborted) onClose();
    } catch (cause) {
      if (!scope?.signal.aborted) toastApiError(gt`Could not rename server`, cause);
    }
    setSaving(false);
  };
  return (
    <form className="flex min-w-0 max-w-[364px] flex-1 items-center gap-1" onSubmit={save}>
      <Input
        aria-label={gt`Server name`}
        value={name}
        maxLength={64}
        onValueChange={setName}
        onFocus={(event) => event.currentTarget.select()}
        disabled={saving}
        autoComplete="off"
        spellCheck={false}
        required
        autoFocus
      />
      <Button
        type="submit"
        size="icon-sm"
        variant="ghost-muted"
        disabled={!canSave}
        aria-label={gt`Save name`}
      >
        {saving ? <Spinner size="sm" /> : <CheckIcon className="size-3.5" aria-hidden />}
      </Button>
      <Button
        size="icon-sm"
        variant="ghost-muted"
        disabled={saving}
        onClick={onClose}
        aria-label={gt`Cancel rename`}
      >
        <XIcon className="size-3.5" aria-hidden />
      </Button>
    </form>
  );
}

function ServerTemplate({ entry }: { entry: AgentEntry }) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const template = AsyncResult.getOrElse(useAtomValue(padcodeTemplateAtom), () => null);
  const [upgrading, setUpgrading] = useState(false);
  const { agent, environmentId, displayName } = entry;
  const upgrade = async () => {
    const scope = registry.get(agentScopeAtom(environmentId));
    setUpgrading(true);
    try {
      await runAgentCommand(registry, agentCommands.upgrade, { environmentId });
      if (!scope?.signal.aborted) {
        registry.refresh(agentConfigAtom(agent.id));
        registry.refresh(agentSecretsAtom(agent.id));
      }
    } catch (cause) {
      if (!scope?.signal.aborted)
        toastApiError(gt`Could not upgrade ${{ label: displayName }}`, cause);
    }
    setUpgrading(false);
  };
  if (agent.template === null) return null;
  return (
    <div className="mt-0.5 flex flex-wrap items-center gap-2 text-xs leading-5 text-muted-foreground">
      <span>{gt`Template v${{ version: agent.template.version }}`}</span>
      {canUpgradeAgent(agent, template) ? (
        <Button
          size="xs"
          variant="outline"
          disabled={upgrading}
          onClick={() => void upgrade()}
          aria-label={gt`Upgrade ${{ label: displayName }}`}
        >
          {upgrading ? <Spinner size="sm" /> : null}
          {upgrading ? gt`Upgrading…` : gt`Upgrade`}
        </Button>
      ) : null}
    </div>
  );
}

function DeleteServer({
  entry,
  onCancel,
  onDeleted,
}: {
  entry: AgentEntry;
  onCancel: () => void;
  onDeleted: () => void;
}) {
  const gt = useGT();
  const registry = useContext(RegistryContext);
  const [deleting, setDeleting] = useState(false);
  const confirm = async () => {
    const account = padcodeAccountSignal();
    setDeleting(true);
    try {
      await runAgentCommand(registry, agentCommands.remove, { environmentId: entry.environmentId });
      if (!account?.aborted) onDeleted();
    } catch (cause) {
      if (!account?.aborted) toastApiError(gt`Could not delete server`, cause);
    }
    setDeleting(false);
  };
  return (
    <div className="flex items-center justify-between gap-3.5 @max-[560px]/servers:flex-col @max-[560px]/servers:items-start">
      <p className="text-xs leading-5 wrap-anywhere text-muted-foreground">
        <T>
          <strong className="font-medium text-foreground">
            Delete <Var>{entry.displayName}</Var>?
          </strong>{" "}
          Everyone will lose access to its sessions and sandbox. This can’t be undone.
        </T>
      </p>
      <div className="flex shrink-0 gap-1 self-end">
        <Button size="sm" variant="ghost" disabled={deleting} onClick={onCancel} autoFocus>
          <T>Cancel</T>
        </Button>
        <Button
          size="sm"
          variant="destructive-outline"
          disabled={deleting}
          onClick={() => void confirm()}
        >
          {deleting ? <Spinner size="sm" /> : null}
          <T>Delete server</T>
        </Button>
      </div>
    </div>
  );
}

function ServerDetails({ entry, onDeleted }: { entry: AgentEntry; onDeleted: () => void }) {
  const gt = useGT();
  const { agent, displayName, environmentId } = entry;
  const { startScratchThread } = useScratchProject();
  const [editing, setEditing] = useState<"rename" | "delete" | null>(null);
  const owner = agent.role === "owner";
  const cancel = () => setEditing(null);
  return (
    <div
      onKeyDown={(event) => {
        if (
          !editing ||
          event.key !== "Escape" ||
          event.nativeEvent.isComposing ||
          event.defaultPrevented
        )
          return;
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) cancel();
      }}
    >
      <header className="flex items-start justify-between gap-3 px-3.75 @max-[560px]/servers:px-2.25 @max-[440px]/servers:flex-wrap">
        <div className="min-w-0 flex-1 @max-[440px]/servers:has-[input]:basis-full">
          <div className="flex min-h-7.5 items-center gap-1">
            {owner && editing === "rename" ? (
              <RenameServer entry={entry} onClose={cancel} />
            ) : (
              <>
                <h2 className="truncate text-lg leading-6.5 font-semibold tracking-tight">
                  {displayName}
                </h2>
                {owner ? (
                  <Button
                    size="icon-sm"
                    variant="ghost-muted"
                    aria-label={gt`Rename server`}
                    onClick={() => setEditing("rename")}
                  >
                    <PencilIcon className="size-3.5" strokeWidth={1.8} aria-hidden />
                  </Button>
                ) : null}
              </>
            )}
          </div>
          {owner ? (
            <ServerTemplate entry={entry} />
          ) : (
            <p className="mt-0.5 text-xs leading-5 text-muted-foreground">
              <T>Shared with you</T>
            </p>
          )}
        </div>
        <Button variant="outline" size="sm" onClick={() => void startScratchThread(environmentId)}>
          <SquarePenIcon className="size-3.75" strokeWidth={1.8} aria-hidden />
          <T>New session</T>
        </Button>
      </header>
      {owner ? (
        <>
          <div className="mt-8 grid gap-8 @max-[560px]/servers:mt-6 @max-[560px]/servers:gap-6">
            <ServerMembersSection agentId={agent.id} label={displayName} />
            <ServerConfiguration agentId={agent.id} />
          </div>
          <footer className="mx-3.75 mt-6">
            {editing === "delete" ? (
              <DeleteServer entry={entry} onCancel={cancel} onDeleted={onDeleted} />
            ) : (
              <Button
                className="-ms-2.5"
                variant="ghost-destructive"
                size="sm"
                onClick={() => setEditing("delete")}
              >
                <Trash2Icon className="size-3.5" strokeWidth={1.8} aria-hidden />
                <T>Delete server</T>
              </Button>
            )}
          </footer>
        </>
      ) : (
        <p className="mx-3.75 mt-6 max-w-[540px] text-xs leading-5.25 text-muted-foreground">
          <T>
            You can see the full history, start new sessions and continue or delete anyone’s
            sessions. You can also edit files and run commands in the shared sandbox.
          </T>
        </p>
      )}
    </div>
  );
}

function ServerDirectory({ server, open, back }: ReturnType<typeof useServerSettingsNavigation>) {
  const gt = useGT();
  const result = useAtomValue(agentDirectoryAtom);
  const error = apiFailureMessage(result);
  if (error !== null) return <SettingsRow title={gt`Could not load servers`} description={error} />;
  if (!AsyncResult.isSuccess(result)) return <SettingsRow title={gt`Loading servers…`} />;
  if (server) {
    const entry = result.value.find(({ agent }) => agent.id === server);
    if (entry) return <ServerDetails key={entry.agent.role} entry={entry} onDeleted={back} />;
    return <SettingsRow title={result.waiting ? gt`Loading servers…` : gt`Server unavailable`} />;
  }
  if (result.value.length === 0) {
    return (
      <SettingsRow
        title={gt`No servers yet`}
        description={gt`Create a server to start your first session.`}
      />
    );
  }
  return (
    <div className="grid grid-cols-3 gap-3.5 @max-[760px]/servers:grid-cols-2 @max-[560px]/servers:grid-cols-1 @max-[560px]/servers:gap-2.5">
      {result.value.map((entry) => (
        <ServerCard key={entry.agent.id} entry={entry} onOpen={open} />
      ))}
    </div>
  );
}

export function ServerSettings({ children }: { children?: ReactNode }) {
  const navigation = useServerSettingsNavigation();
  const { server, open, back } = navigation;
  const searchableSetting = useSearchableSetting();
  const userId = useAtomValue(padcodeUserIdAtom);
  const listScroll = useRef(0);
  const restoreListScroll = (viewport: HTMLDivElement | null) => {
    if (!viewport) return;
    viewport.scrollTop = listScroll.current;
    return () => {
      listScroll.current = viewport.scrollTop;
    };
  };
  return (
    <div className="@container/servers flex min-h-0 flex-1 flex-col">
      <SettingsPageContainer
        key={`${userId}:${server ?? ""}`}
        scrollRef={server ? undefined : restoreListScroll}
        className="max-w-[912px] px-8 pt-6.5 pb-9 sm:px-8 @max-[760px]/servers:px-6 @max-[560px]/servers:px-4 @max-[560px]/servers:pt-5"
      >
        {server === "new" ? (
          <NewServerSettings onCreated={open} onCancel={back} />
        ) : server === "join" ? (
          <JoinServerSettings onJoined={open} onCancel={back} />
        ) : server ? (
          <ServerDirectory {...navigation} />
        ) : (
          <>
            <SettingsSearchTarget {...searchableSetting("remote-environments")}>
              <header
                className="mb-4 flex min-h-7 flex-wrap items-center justify-between gap-2"
                data-settings-scroll-target
              >
                <h2 className="text-base font-semibold tracking-tight">
                  <T>Servers</T>
                </h2>
                <div className="flex items-center gap-1.5 @max-[560px]/servers:gap-0.5">
                  <Button variant="ghost" size="sm" onClick={() => open("join")}>
                    <Link2Icon aria-hidden strokeWidth={1.8} className="size-3.75" />
                    <T>Join server</T>
                  </Button>
                  <Button variant="outline" size="sm" onClick={() => open("new")}>
                    <PlusIcon aria-hidden strokeWidth={1.8} className="size-3.75" />
                    <T>New server</T>
                  </Button>
                </div>
              </header>
              <ServerDirectory {...navigation} />
            </SettingsSearchTarget>
            {children}
          </>
        )}
      </SettingsPageContainer>
    </div>
  );
}
