import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { ModelProvider } from "@paddockai/client";
import { AsyncResult } from "effect/reactivity";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { PlusIcon } from "lucide-react";
import { type ReactNode, useState } from "react";

import {
  createModelProvider,
  deleteModelProvider,
  type ModelProviderKind,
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

const PROVIDER_KINDS = [
  { kind: "anthropic", label: msg("Anthropic") },
  { kind: "openai", label: msg("OpenAI") },
  { kind: "anthropic-compatible", label: msg("Anthropic-compatible") },
  { kind: "openai-compatible", label: msg("OpenAI-compatible") },
] as const;

function useKindLabel() {
  const m = useMessages();
  return (kind: ModelProviderKind) => {
    const entry = PROVIDER_KINDS.find((candidate) => candidate.kind === kind);
    return entry === undefined ? kind : m(entry.label);
  };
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
  const kindLabel = useKindLabel();
  const [name, setName] = useState(existing?.name ?? "");
  const [kind, setKind] = useState<ModelProviderKind>(existing?.kind ?? "anthropic");
  const [baseUrl, setBaseUrl] = useState(existing?.baseUrl ?? "");
  const [apiKey, setApiKey] = useState("");
  const [models, setModels] = useState(() =>
    (existing?.models ?? []).map((model) => model.id).join(", "),
  );
  const [testModel, setTestModel] = useState("");
  const [saving, setSaving] = useState(false);
  const compatible = kind === "anthropic-compatible" || kind === "openai-compatible";
  const canSave =
    !saving &&
    name.trim() !== "" &&
    (existing !== null || apiKey !== "") &&
    (!compatible || existing !== null || baseUrl.trim() !== "") &&
    modelList(models).length > 0;

  const save = async () => {
    if (!canSave) return;
    setSaving(true);
    const trimmedBaseUrl = compatible ? baseUrl.trim() : "";
    const trimmedTestModel = testModel.trim();
    try {
      if (existing === null) {
        await createModelProvider({
          name: name.trim(),
          kind,
          apiKey,
          models: modelList(models),
          ...(trimmedBaseUrl !== "" ? { baseUrl: trimmedBaseUrl } : {}),
          ...(trimmedTestModel !== "" ? { testModel: trimmedTestModel } : {}),
        });
      } else {
        await updateModelProvider(existing.name, {
          models: modelList(models),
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
    } finally {
      setSaving(false);
    }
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
              <Field id="model-provider-kind" label={gt`Kind`}>
                <Select
                  value={kind}
                  disabled={existing !== null || saving}
                  onValueChange={(value) => {
                    const match = PROVIDER_KINDS.find((entry) => entry.kind === value);
                    if (match) setKind(match.kind);
                  }}
                >
                  <SelectTrigger id="model-provider-kind" size="sm" aria-label={gt`Kind`}>
                    <SelectValue>{kindLabel(kind)}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup>
                    {PROVIDER_KINDS.map((entry) => (
                      <SelectItem key={entry.kind} value={entry.kind}>
                        {kindLabel(entry.kind)}
                      </SelectItem>
                    ))}
                  </SelectPopup>
                </Select>
              </Field>
              {compatible ? (
                <Field id="model-provider-base-url" label={gt`Base URL`}>
                  <Input
                    id="model-provider-base-url"
                    value={baseUrl}
                    disabled={saving}
                    onChange={(event) => setBaseUrl(event.target.value)}
                    placeholder="https://"
                    required
                  />
                </Field>
              ) : null}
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
    } finally {
      setDeleting(false);
    }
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
  const kindLabel = useKindLabel();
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
                description: outcome.error ?? gt`The provider rejected the request.`,
              },
        ),
      );
      onChanged();
    } catch (cause) {
      toastApiError(gt`Could not test the model provider`, cause);
    } finally {
      setTesting(false);
    }
  };
  const count = provider.models.length;
  return (
    <SettingsRow
      title={provider.name}
      description={
        <span className="block truncate">
          {kindLabel(provider.kind)}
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
          description={gt`Add an API key for Anthropic, OpenAI or a compatible endpoint to use its models in threads.`}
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
