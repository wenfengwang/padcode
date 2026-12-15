import { cloudSpeechDisclosure } from "@t3tools/shared/speechCopy";
import {
  CloudSpeechApiKey,
  CloudSpeechModelId,
  CLOUD_SPEECH_LABELS,
  CLOUD_SPEECH_PROVIDER_NAMES,
  type CloudSpeechProvider,
} from "@t3tools/contracts";
import type { VoiceModel } from "@t3tools/padcode-api/contract/voice";
import * as Schema from "effect/Schema";
import { useEffect, useId, useState } from "react";
import { T, useGT, useMessages, Var } from "gt-react";

import { fetchVoiceModels } from "../../padcodeApi";
import {
  clearVoiceConfig,
  refreshVoiceConfig,
  updateVoiceConfig,
  useVoiceConfig,
} from "../../speech/voiceConfig";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
  ComboboxPopup,
  useComboboxFilter,
} from "../ui/combobox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Label } from "../ui/label";
import { SecretInput } from "./SecretInput";
import { SecretSourceSelect } from "./SecretSourceInput";

const isApiKey = Schema.is(CloudSpeechApiKey);
const isModelId = Schema.is(CloudSpeechModelId);
const PADCODE = "Padcode";

function useVoiceModels(enabled: boolean) {
  const [request, setRequest] = useState(0);
  const [result, setResult] = useState<{
    readonly request: number;
    readonly models: ReadonlyArray<VoiceModel> | null;
  } | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the OpenRouter catalog from the Padcode API while the dialog is open
  useEffect(() => {
    if (!enabled) return;
    let disposed = false;
    void fetchVoiceModels().then(
      (models) => {
        if (!disposed) setResult({ request, models });
      },
      () => {
        if (!disposed) setResult({ request, models: null });
      },
    );
    return () => {
      disposed = true;
    };
  }, [enabled, request]);
  const current = result?.request === request ? result : null;
  return {
    models: current?.models ?? null,
    failed: current !== null && current.models === null,
    retry: () => setRequest((value) => value + 1),
  };
}

function ModelPicker({
  models,
  value,
  onChange,
  disabled,
  current,
}: {
  models: ReadonlyArray<VoiceModel>;
  value: string;
  onChange: (next: string) => void;
  disabled: boolean;
  /** The saved model, flagged when the catalog no longer lists it. */
  current: string | undefined;
}) {
  const gt = useGT();
  const { contains } = useComboboxFilter();
  const selected = models.find((model) => model.id === value) ?? null;
  const delisted = current !== undefined && !models.some((model) => model.id === current);
  return (
    <div className="grid gap-1">
      <Combobox
        items={models}
        itemToStringLabel={(model: VoiceModel) => model.name}
        itemToStringValue={(model: VoiceModel) => model.id}
        filter={(model: VoiceModel, query) =>
          contains(model.name, query) || contains(model.id, query)
        }
        value={selected}
        onValueChange={(model) => onChange(model?.id ?? "")}
        autoHighlight
        disabled={disabled}
      >
        <ComboboxInput
          id="voice-cloud-model"
          aria-label={gt`OpenRouter model`}
          placeholder={gt`Search transcription models`}
          autoFocus
          size="sm"
        />
        <ComboboxPopup>
          <ComboboxEmpty>
            <T>No transcription model matches.</T>
          </ComboboxEmpty>
          <ComboboxList scrollAreaClassName="max-h-64">
            {(model: VoiceModel) => (
              <ComboboxItem key={model.id} value={model}>
                <span className="flex min-w-0 flex-col">
                  <span className="truncate">{model.name}</span>
                  <span className="truncate text-xs text-muted-foreground">{model.id}</span>
                </span>
              </ComboboxItem>
            )}
          </ComboboxList>
        </ComboboxPopup>
      </Combobox>
      {delisted ? (
        <p className="text-sm text-destructive" role="alert">
          <T>
            OpenRouter no longer lists <Var>{current}</Var>. Dictation stays off until you choose
            another model.
          </T>
        </p>
      ) : selected ? (
        <p className="truncate text-xs text-muted-foreground">{selected.id}</p>
      ) : null}
    </div>
  );
}

export function CloudVoiceConfiguration({
  provider,
  close,
}: {
  provider: CloudSpeechProvider;
  close: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const name = CLOUD_SPEECH_LABELS[provider];
  const company = CLOUD_SPEECH_PROVIDER_NAMES[provider];
  const routed = provider === "openrouter";
  const formId = useId();
  const { config, error: configError } = useVoiceConfig();
  const active = config?.configured === true && config.provider === provider;
  const maskedKey = active ? config.maskedKey : null;
  const currentModel = active && routed ? config.model : undefined;
  const catalog = useVoiceModels(routed);
  const [remove, setRemove] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [model, setModel] = useState(currentModel ?? "");
  const [draft, setDraft] = useState("");
  const apiKey = isApiKey(draft.trim()) ? draft.trim() : undefined;
  const modelChosen =
    isModelId(model) && (catalog.models?.some((entry) => entry.id === model) ?? false);
  const keyReady = draft.trim() ? apiKey !== undefined : active;
  const modelChanged = model !== (currentModel ?? "");
  const canSubmit = routed
    ? modelChosen && keyReady && (!active || modelChanged || apiKey !== undefined)
    : apiKey !== undefined;

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      await action();
      close();
    } catch {
      setError(gt`Couldn’t save this change. Check your connection and try again.`);
    }
    setBusy(false);
  };
  const submit = () => {
    if (!canSubmit) return;
    void run(() =>
      updateVoiceConfig({
        provider,
        ...(routed ? { model } : {}),
        ...(apiKey !== undefined ? { apiKey } : {}),
      }),
    );
  };

  const keyField = (
    <>
      <Label htmlFor="voice-cloud-key">{active ? gt`Replace API key` : gt`API key`}</Label>
      <div className="flex min-w-0 items-start gap-2">
        <SecretSourceSelect
          value={null}
          sources={[]}
          label={gt`${{ company }} API key`}
          disabled
          onValueChange={() => {}}
        />
        <div className="min-w-0 flex-1">
          <SecretInput
            id="voice-cloud-key"
            name="key"
            aria-label={gt`${{ company }} API key`}
            autoFocus={!routed}
            placeholder={gt`Enter API key`}
            value={draft}
            configured={active}
            disabled={busy}
            maxLength={4096}
            onChange={(event) => setDraft(event.target.value)}
          />
        </div>
      </div>
      <p className="text-sm text-muted-foreground">
        {draft.trim() && !apiKey ? (
          gt`Enter an API key, not a URL or secret reference.`
        ) : maskedKey ? (
          <T>
            Saved key <Var>{maskedKey}</Var>. Leave blank to keep it.
          </T>
        ) : (
          gt`The key is stored encrypted on Padcode and is never shown again.`
        )}
      </p>
    </>
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) close();
      }}
    >
      <DialogPopup className="max-w-md" showCloseButton={!busy}>
        <DialogHeader>
          <DialogTitle>
            {remove
              ? gt`Remove the ${{ company }} key?`
              : active
                ? routed
                  ? gt`Manage OpenRouter dictation`
                  : gt`Manage ${{ company }} key`
                : gt`Use ${{ name }} for dictation?`}
          </DialogTitle>
          <DialogDescription>
            {remove
              ? gt`Dictation stops on every device until you add a key again.`
              : cloudSpeechDisclosure(provider, PADCODE, messages)}
          </DialogDescription>
        </DialogHeader>
        {!remove && (
          <DialogPanel>
            {config === null && configError !== null ? (
              <Button size="sm" variant="outline" onClick={() => void refreshVoiceConfig()}>
                <T>Retry loading API key</T>
              </Button>
            ) : null}
            <form
              id={formId}
              className="grid gap-3"
              onSubmit={(event) => {
                event.preventDefault();
                submit();
              }}
            >
              {routed && (
                <div className="grid gap-2">
                  <Label htmlFor="voice-cloud-model">
                    <T>Model</T>
                  </Label>
                  {catalog.models ? (
                    <ModelPicker
                      models={catalog.models}
                      value={model}
                      onChange={setModel}
                      disabled={busy}
                      current={currentModel}
                    />
                  ) : catalog.failed ? (
                    <Button size="sm" variant="outline" type="button" onClick={catalog.retry}>
                      <T>Retry loading models</T>
                    </Button>
                  ) : (
                    <p role="status" className="text-sm text-muted-foreground">
                      <T>Loading transcription models…</T>
                    </p>
                  )}
                </div>
              )}
              <div className="grid gap-2">{keyField}</div>
            </form>
          </DialogPanel>
        )}
        {error && (
          <p className="px-6 text-sm text-destructive" role="alert">
            {error}
          </p>
        )}
        <DialogFooter>
          {active && !remove && (
            <div className="sm:mr-auto">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => setRemove(true)}
              >
                <T>Remove key…</T>
              </Button>
            </div>
          )}
          <Button type="button" size="sm" variant="outline" disabled={busy} onClick={close}>
            <T>Cancel</T>
          </Button>
          {remove ? (
            <Button
              type="button"
              size="sm"
              variant="destructive"
              disabled={busy}
              onClick={() => void run(clearVoiceConfig)}
            >
              <T>Remove key</T>
            </Button>
          ) : (
            <Button type="submit" form={formId} size="sm" disabled={busy || !canSubmit}>
              {active ? gt({ context: "verb" })`Save` : gt`Save and enable`}
            </Button>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
