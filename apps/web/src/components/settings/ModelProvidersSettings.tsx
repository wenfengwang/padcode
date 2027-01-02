import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { ModelProvider } from "@paddockai/server";
import { AsyncResult } from "effect/reactivity";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import {
  createModelProvider,
  deleteModelProvider,
  testModelProvider,
  updateModelProvider,
} from "../../padcodeApi";
import { modelProvidersAtom } from "../../state/agents";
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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { apiFailureMessage, toastApiError } from "./apiFeedback";
import { SecretInput } from "./SecretInput";
import { SettingsRow, SettingsSection } from "./settingsLayout";

type Protocols = ModelProvider["protocols"];
type Protocol = Protocols[number];

const PROTOCOLS: Readonly<Record<Protocol, { readonly label: string; readonly baseUrl: string }>> =
  {
    anthropic: { label: msg("Anthropic"), baseUrl: "https://api.anthropic.com" },
    openai: { label: msg("OpenAI"), baseUrl: "https://api.openai.com" },
  };

const PROTOCOL_CHOICES = ["anthropic", "openai", "both"] as const;
type ProtocolChoice = (typeof PROTOCOL_CHOICES)[number];

/** The first protocol is the preferred one, so an existing provider's order is kept. */
function chosenProtocols(choice: ProtocolChoice, existing: ModelProvider | null): Protocols {
  return choice === "both"
    ? [...new Set<Protocol>([...(existing?.protocols ?? []), "anthropic", "openai"])]
    : [choice];
}

function protocolChoice(protocols: Protocols): ProtocolChoice {
  return protocols.length > 1 ? "both" : (protocols[0] ?? "anthropic");
}

function modelList(text: string): string[] {
  return text
    .split(",")
    .map((model) => model.trim())
    .filter((model) => model !== "");
}

function Field({
  id,
  label,
  children,
}: {
  readonly id: string;
  readonly label: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
    </div>
  );
}

function ProviderDialog({
  existing,
  onClose,
  onSaved,
}: {
  readonly existing: ModelProvider | null;
  readonly onClose: () => void;
  readonly onSaved: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const choiceLabel = (value: ProtocolChoice) =>
    value === "both" ? gt`Anthropic and OpenAI` : m(PROTOCOLS[value].label);
  const [name, setName] = useState(existing?.name ?? "");
  const [choice, setChoice] = useState(() => protocolChoice(existing?.protocols ?? []));
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState(() =>
    (existing?.models ?? []).map((model) => model.id).join(", "),
  );
  const [testModel, setTestModel] = useState("");
  const [saving, setSaving] = useState(false);
  const canSave =
    !saving &&
    name.trim() !== "" &&
    (existing !== null || apiKey !== "") &&
    (choice !== "both" || baseUrl.trim() !== "") &&
    modelList(models).length > 0;

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    const protocols = chosenProtocols(choice, existing);
    const trimmedBaseUrl = baseUrl.trim();
    const trimmedTestModel = testModel.trim();
    try {
      if (existing === null) {
        await createModelProvider({
          name: name.trim(),
          protocols,
          apiKey,
          models: modelList(models),
          ...(trimmedBaseUrl !== "" ? { baseUrl: trimmedBaseUrl } : {}),
          ...(trimmedTestModel !== "" ? { testModel: trimmedTestModel } : {}),
        });
      } else {
        await updateModelProvider(existing.name, {
          models: modelList(models),
          ...(choice !== protocolChoice(existing.protocols) ? { protocols } : {}),
          ...(trimmedBaseUrl !== "" && trimmedBaseUrl !== existing.baseUrl
            ? { baseUrl: trimmedBaseUrl }
            : {}),
          ...(apiKey !== "" ? { apiKey } : {}),
          ...(trimmedTestModel !== "" ? { testModel: trimmedTestModel } : {}),
        });
      }
      onSaved();
      onClose();
    } catch (cause) {
      toastApiError(gt`Could not save the model provider`, cause);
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
              {existing === null ? gt`Add model provider` : gt`Edit ${{ name: existing.name }}`}
            </DialogTitle>
          </DialogHeader>
          <DialogPanel>
            <div className="grid gap-3">
              <Field id="model-provider-name" label={gt`Name`}>
                <Input
                  id="model-provider-name"
                  value={name}
                  disabled={existing !== null || saving}
                  onChange={(event) => setName(event.target.value)}
                  required
                  autoFocus={existing === null}
                />
              </Field>
              <Field id="model-provider-protocol" label={gt`Protocol`}>
                <Select
                  value={choice}
                  disabled={saving}
                  onValueChange={(value) => {
                    if (value !== null) setChoice(value);
                  }}
                >
                  <SelectTrigger id="model-provider-protocol" size="sm" aria-label={gt`Protocol`}>
                    <SelectValue>{choiceLabel(choice)}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {PROTOCOL_CHOICES.map((value) => (
                      <SelectItem key={value} value={value}>
                        {choiceLabel(value)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>
              <Field
                id="model-provider-base-url"
                label={choice === "both" ? gt`Base URL` : gt`Base URL (optional)`}
              >
                <Input
                  id="model-provider-base-url"
                  value={baseUrl}
                  disabled={saving}
                  onChange={(event) => setBaseUrl(event.target.value)}
                  placeholder={choice === "both" ? undefined : PROTOCOLS[choice].baseUrl}
                  required={choice === "both"}
                />
              </Field>
              <Field id="model-provider-api-key" label={gt`API key`}>
                <SecretInput
                  id="model-provider-api-key"
                  configured={existing !== null}
                  value={apiKey}
                  disabled={saving}
                  onChange={(event) => setApiKey(event.target.value)}
                />
              </Field>
              <Field id="model-provider-models" label={gt`Models`}>
                <Input
                  id="model-provider-models"
                  value={models}
                  disabled={saving}
                  onChange={(event) => setModels(event.target.value)}
                  placeholder={gt`claude-sonnet-4-5, claude-haiku-4-5`}
                />
              </Field>
              <Field id="model-provider-test-model" label={gt`Test model (optional)`}>
                <Input
                  id="model-provider-test-model"
                  value={testModel}
                  disabled={saving}
                  onChange={(event) => setTestModel(event.target.value)}
                />
              </Field>
            </div>
          </DialogPanel>
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" disabled={saving} />}>
              <T>Cancel</T>
            </DialogClose>
            <Button type="submit" disabled={!canSave}>
              {saving ? <Spinner size="sm" /> : null}
              <T>Save provider</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function DeleteProviderButton({
  provider,
  onDeleted,
}: {
  readonly provider: ModelProvider;
  readonly onDeleted: () => void;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const confirm = async () => {
    setDeleting(true);
    try {
      await deleteModelProvider(provider.name);
      setOpen(false);
      onDeleted();
    } catch (cause) {
      toastApiError(gt`Could not delete the model provider`, cause);
    }
    setDeleting(false);
  };
  return (
    <>
      <Button
        size="xs"
        variant="ghost-destructive"
        aria-label={gt`Delete ${{ name: provider.name }}`}
        onClick={() => setOpen(true)}
      >
        <T>Delete</T>
      </Button>
      <AlertDialog open={open} onOpenChange={(next) => !deleting && setOpen(next)}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Delete <Var>{provider.name}</Var>?
              </T>
            </AlertDialogTitle>
            <AlertDialogDescription>
              <T>Threads that use its models can no longer reach them.</T>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" disabled={deleting} />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button variant="destructive" disabled={deleting} onClick={() => void confirm()}>
              <T>Delete provider</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function ProviderRow({
  provider,
  onEdit,
  onChanged,
}: {
  readonly provider: ModelProvider;
  readonly onEdit: () => void;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [testing, setTesting] = useState(false);
  const test = async () => {
    setTesting(true);
    try {
      const outcome = await testModelProvider(provider.name);
      toastManager.add(
        stackedThreadToast(
          outcome.ok
            ? { type: "success", title: gt`${{ name: provider.name }} works` }
            : {
                type: "error",
                title: gt`${{ name: provider.name }} failed its test`,
                description: outcome.protocols
                  .filter((result) => !result.ok)
                  .map((result) => {
                    const protocol = m(PROTOCOLS[result.protocol].label);
                    const error = result.error ?? gt`The provider rejected the request.`;
                    return gt`${{ protocol }}: ${{ error }}`;
                  })
                  .join("\n"),
              },
        ),
      );
      onChanged();
    } catch (cause) {
      toastApiError(gt`Could not test the model provider`, cause);
    }
    setTesting(false);
  };
  const count = provider.models.length;
  return (
    <SettingsRow
      title={provider.name}
      description={
        <span className="block truncate">
          {provider.protocols.map((protocol) => m(PROTOCOLS[protocol].label)).join(", ")}
          {" · "}
          <span className="font-mono">{provider.keyPreview}</span>
          {" · "}
          {count === 1 ? gt`1 model` : gt`${{ count }} models`}
          {provider.status === "failing" ? (
            <span className="text-destructive">
              {" · "}
              {provider.lastError ?? gt`Failing`}
            </span>
          ) : null}
        </span>
      }
      control={
        <div className="flex items-center gap-1">
          <Button
            size="xs"
            variant="ghost"
            disabled={testing}
            aria-label={gt`Test ${{ name: provider.name }}`}
            onClick={() => void test()}
          >
            {testing ? <Spinner size="sm" /> : null}
            <T>Test</T>
          </Button>
          <Button
            size="xs"
            variant="ghost"
            aria-label={gt`Edit ${{ name: provider.name }}`}
            onClick={onEdit}
          >
            <T>Edit</T>
          </Button>
          <DeleteProviderButton provider={provider} onDeleted={onChanged} />
        </div>
      }
    />
  );
}

export function ModelProvidersSettings() {
  const gt = useGT();
  const result = useAtomValue(modelProvidersAtom);
  const refresh = useAtomRefresh(modelProvidersAtom);
  const [dialog, setDialog] = useState<{ readonly existing: ModelProvider | null } | null>(null);
  const error = apiFailureMessage(result);
  return (
    <SettingsSection
      id="model-providers"
      title={gt`Model providers`}
      headerAction={
        <Button size="xs" variant="outline" onClick={() => setDialog({ existing: null })}>
          <PlusIcon className="size-3" aria-hidden />
          <T>Add provider</T>
        </Button>
      }
    >
      {error !== null ? (
        <SettingsRow title={gt`Could not load model providers`} description={error} />
      ) : !AsyncResult.isSuccess(result) ? (
        <SettingsRow title={gt`Loading model providers…`} />
      ) : result.value.length === 0 ? (
        <SettingsRow
          title={gt`No model providers`}
          description={gt`Add an API key for Anthropic, OpenAI or another vendor of their APIs to use its models in threads.`}
        />
      ) : (
        result.value.map((provider) => (
          <ProviderRow
            key={provider.name}
            provider={provider}
            onEdit={() => setDialog({ existing: provider })}
            onChanged={refresh}
          />
        ))
      )}
      {dialog !== null ? (
        <ProviderDialog
          existing={dialog.existing}
          onClose={() => setDialog(null)}
          onSaved={refresh}
        />
      ) : null}
    </SettingsSection>
  );
}
