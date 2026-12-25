import { T, useGT, useMessages, plural, part } from "gt-react-native";
import { RegistryContext, useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { cloudSpeechDisclosure } from "@t3tools/shared/speechCopy";
import type { SecretRequestSource } from "@t3tools/client-runtime/secret-request";
import {
  CLOUD_SPEECH_LABELS,
  CLOUD_SPEECH_PROVIDER_NAMES,
  CloudSpeechProvider,
  CloudSpeechApiKey,
  CloudSpeechModelId,
  type CloudSpeechModel,
  type SecretProviderId,
} from "@t3tools/contracts";
import type { VoiceConfigInput } from "@t3tools/padcode-api/contract/voice";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { type ReactNode, use, useState } from "react";
import { ScrollView, TextInput, View } from "react-native";
import { Sheet } from "../../components/ui/Sheet";
import * as Dialog from "../../components/ui/Dialog";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { Chip } from "../../components/ui/Chip";
import { ListSection } from "../../components/ui/ListSection";
import { padcodeAuthAtom, padcodeUserIdAtom } from "../../state/padcodeAuthState";
import {
  configuredVoiceAtom,
  refreshVoiceConfig,
  updateVoiceConfig,
  voiceConfigAtom,
  voiceModelsAtom,
} from "../../state/voiceConfig";

const isApiKey = Schema.is(CloudSpeechApiKey);
const isModelId = Schema.is(CloudSpeechModelId);
const MODEL_ROWS = 6;
const PADCODE = "Padcode";
const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];

export function CloudVoiceChoice({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const gt = useGT();
  const config = useAtomValue(voiceConfigAtom);
  const active = useAtomValue(configuredVoiceAtom);
  const userId = useAtomValue(padcodeUserIdAtom);
  const usable = userId !== null;
  return (
    <>
      <ListChoiceRow
        label={gt`Cloud provider`}
        description={
          active
            ? `${CLOUD_SPEECH_LABELS[active.provider]}${active.provider === "openrouter" ? ` · ${active.model}` : ""}`
            : !usable
              ? gt`Not connected`
              : AsyncResult.isFailure(config)
                ? gt`Could not load keys · Retry`
                : AsyncResult.isSuccess(config) && config.value
                  ? gt`Use your own API key`
                  : gt`Checking API keys…`
        }
        selected={active !== null}
        disabled={!usable}
        onPress={() => onOpenChange(true)}
      />
      {open && usable && <CloudChoices key={userId} onClose={() => onOpenChange(false)} />}
    </>
  );
}

function ModelPicker({
  models,
  value,
  current,
  disabled,
  onChange,
}: {
  models: ReadonlyArray<CloudSpeechModel>;
  value: string;
  current: string | undefined;
  disabled: boolean;
  onChange: (model: CloudSpeechModelId) => void;
}) {
  const gt = useGT();
  const [query, setQuery] = useState("");
  const [showAll, setShowAll] = useState(false);
  const needle = query.trim().toLowerCase();
  const selected = models.find((model) => model.id === value);
  const matches = models.filter((model) =>
    `${model.name} ${model.id}`.toLowerCase().includes(needle),
  );
  const shown = showAll ? matches : matches.slice(0, MODEL_ROWS);
  const delisted = current !== undefined && !models.some((model) => model.id === current);
  return (
    <ListSection
      title={gt`Model`}
      footer={
        delisted
          ? gt`${{ provider: "OpenRouter" }} no longer lists ${{ model: current }}. Dictation stays off until you choose another model.`
          : undefined
      }
    >
      <View className="px-4 py-3">
        <TextInput
          accessibilityLabel={gt`Search ${{ provider: "OpenRouter" }} models`}
          placeholder={gt`Search transcription models`}
          autoCapitalize="none"
          autoCorrect={false}
          editable={!disabled}
          value={query}
          onChangeText={setQuery}
          className="rounded-lg bg-background px-3 py-2 text-foreground"
        />
      </View>
      {selected && !shown.some((model) => model.id === selected.id) ? (
        <ListChoiceRow
          label={selected.name}
          description={selected.id}
          selected
          separated
          disabled={disabled}
          onPress={() => {}}
        />
      ) : null}
      {shown.map((model) => (
        <ListChoiceRow
          key={model.id}
          label={model.name}
          description={model.id}
          selected={model.id === value}
          separated
          disabled={disabled}
          onPress={() => onChange(model.id)}
        />
      ))}
      {matches.length === 0 ? (
        <Separated>
          <Text className="px-4 py-3 text-sm text-foreground-muted">
            <T>No transcription model matches.</T>
          </Text>
        </Separated>
      ) : matches.length > shown.length ? (
        <Separated>
          <ListActionRow
            label={gt`${plural(
              { count: matches.length },
              {
                one: part`Show all ${{ count: matches.length }} models`,
                other: part`Show all ${{ count: matches.length }} models`,
              },
            )}`}
            onPress={() => setShowAll(true)}
          />
        </Separated>
      ) : null}
    </ListSection>
  );
}

/** A hairline above a row that has no `separated` prop of its own. */
function Separated({ children }: { children: ReactNode }) {
  return <View className="border-t border-border-subtle">{children}</View>;
}

function CloudChoices({ onClose }: { onClose: () => void }) {
  const gt = useGT();
  const messages = useMessages();
  const registry = use(RegistryContext);
  const auth = useAtomValue(padcodeAuthAtom);
  const config = useAtomValue(voiceConfigAtom);
  const canManage = auth.status === "signedIn";
  const active = useAtomValue(configuredVoiceAtom);
  const [editor, setEditing] = useState<{
    base: typeof config;
    provider: CloudSpeechProvider;
    enable: boolean;
  } | null>(null);
  const editing = editor?.base === config ? editor : null;
  const catalogAtom = voiceModelsAtom(
    canManage && editing?.provider === "openrouter" ? auth.me.userId : null,
  );
  const models = useAtomValue(catalogAtom);
  const reloadModels = useAtomRefresh(catalogAtom);
  const [draft, setDraft] = useState("");
  const [model, setModel] = useState("");
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(null);
  const sources = NO_SOURCES;
  const source = sources.find((candidate) => candidate.id === sourceId);
  const credential = isApiKey(draft.trim()) ? draft.trim() : undefined;
  const [saving, setSaving] = useState(false);
  const activeModel = active?.provider === "openrouter" ? active.model : undefined;
  const edit = (provider: CloudSpeechProvider, enable: boolean) => {
    setSourceId(null);
    setDraft("");
    setModel(provider === "openrouter" ? (activeModel ?? "") : "");
    setEditing({ base: config, provider, enable });
  };
  const reset = () => {
    setDraft("");
    setModel("");
    setEditing(null);
  };
  const save = async (input: VoiceConfigInput | null) => {
    if (
      !canManage ||
      saving ||
      registry.get(padcodeAuthAtom) !== auth ||
      registry.get(voiceConfigAtom) !== config
    )
      return;
    setSaving(true);
    try {
      await updateVoiceConfig(input);
    } catch {
      if (registry.get(padcodeAuthAtom) !== auth) return;
      setSaving(false);
      Dialog.alert(gt`Could not update the API key`, gt`Check your connection and try again.`);
      return;
    }
    if (registry.get(padcodeAuthAtom) === auth) onClose();
  };
  const catalog = AsyncResult.isSuccess(models) ? models.value : null;
  const content = (() => {
    if (!AsyncResult.isSuccess(config) || !config.value)
      return (
        <ListSection>
          <ListActionRow
            label={
              !canManage
                ? gt`Not connected`
                : config._tag === "Failure"
                  ? gt`Could not load keys · Retry`
                  : gt`Checking API keys…`
            }
            disabled={!canManage || config._tag !== "Failure"}
            onPress={() => void refreshVoiceConfig()}
          />
        </ListSection>
      );
    if (!editing)
      return (
        <ListSection
          footer={gt`Audio is sent through ${{ environment: PADCODE }} using its API key.`}
        >
          {CloudSpeechProvider.literals.map((provider, index) => {
            const label = CLOUD_SPEECH_LABELS[provider];
            const routed = provider === "openrouter";
            const isActive = active?.provider === provider;
            const key = isActive;
            return (
              <ListChoiceRow
                key={provider}
                label={label}
                leading={
                  <ProviderIcon provider={provider === "openai" ? "codex" : provider} size={20} />
                }
                selected={isActive}
                separated={index > 0}
                disabled={(!key && !canManage) || saving}
                description={
                  isActive && routed
                    ? canManage
                      ? gt`${{ model: activeModel }} · Tap to change model or key`
                      : gt`${{ model: activeModel }} · Tap to change model`
                    : isActive && key && canManage
                      ? gt`Tap to manage key`
                      : key
                        ? routed
                          ? gt`API key saved · choose a model to use it`
                          : gt`API key saved`
                        : canManage
                          ? gt`Add an API key to use this provider`
                          : gt`Ask an environment administrator to add an API key`
                }
                onPress={() => {
                  if (routed) return edit(provider, !isActive);
                  if (!key) return edit(provider, true);
                  if (isActive) {
                    if (canManage) edit(provider, false);
                    return;
                  }
                  Dialog.confirm({
                    title: gt`Use ${{ provider: label }} for dictation?`,
                    message: gt`${{ disclosure: cloudSpeechDisclosure(provider, PADCODE, messages) }} Select This device to stop sharing.`,
                    confirmText: gt`Use ${{ provider: label }}`,
                    onConfirm: () => void save({ provider }),
                  });
                }}
              />
            );
          })}
        </ListSection>
      );

    const provider = editing.provider;
    const label = CLOUD_SPEECH_LABELS[provider];
    const company = CLOUD_SPEECH_PROVIDER_NAMES[provider];
    const routed = provider === "openrouter";
    const disclosure = cloudSpeechDisclosure(provider, PADCODE, messages);
    const isActive = active?.provider === provider;
    const key = isActive;
    const modelChosen = isModelId(model) && (catalog?.some((entry) => entry.id === model) ?? false);
    const modelChanged = model !== (activeModel ?? "");
    const keyChanged = credential !== undefined;
    const routedReady =
      modelChosen &&
      (draft.trim() ? credential !== undefined : key) &&
      (!isActive || modelChanged || keyChanged);
    const saveRouted = () => {
      if (!routedReady) return;
      void save({ provider, model, ...(credential === undefined ? {} : { apiKey: credential }) });
    };
    const submit = () => {
      if (routed) saveRouted();
      else if (credential) void save({ provider, apiKey: credential });
    };
    const keyFooter =
      draft && !credential
        ? (source?.invalidReferenceMessage ?? gt`Enter a valid API key.`)
        : routed
          ? key && !credential
            ? gt`API key saved`
            : gt`Stored securely, never shown to the agent`
          : editing.enable
            ? gt`Stored securely, never shown to the agent`
            : gt`Updates the ${{ company }} key on ${{ environment: PADCODE }}. Your dictation destination stays the same.`;
    return (
      <>
        <Text className="px-2 text-sm text-foreground-muted">{disclosure}</Text>
        {routed ? (
          catalog ? (
            <ModelPicker
              models={catalog}
              value={model}
              current={activeModel}
              disabled={saving}
              onChange={setModel}
            />
          ) : (
            <ListSection title={gt`Model`}>
              <ListActionRow
                label={
                  AsyncResult.isFailure(models)
                    ? gt`Could not load models · Retry`
                    : gt`Loading transcription models…`
                }
                disabled={!AsyncResult.isFailure(models)}
                onPress={reloadModels}
              />
            </ListSection>
          )
        ) : null}
        {canManage ? (
          <ListSection title={gt`API key`} footer={keyFooter}>
            <View className="gap-3 px-4 py-3">
              {sources.length > 0 && (
                <View className="flex-row flex-wrap gap-2">
                  <Chip
                    label={gt({ context: "enter the secret value directly" })`Value`}
                    size="small"
                    selected={sourceId === null}
                    disabled={saving}
                    onPress={() => {
                      setDraft("");
                      setSourceId(null);
                    }}
                  />
                  {sources.map((candidate) => (
                    <Chip
                      key={candidate.id}
                      label={candidate.label}
                      size="small"
                      selected={sourceId === candidate.id}
                      disabled={saving}
                      onPress={() => {
                        setDraft("");
                        setSourceId(candidate.id);
                      }}
                    />
                  ))}
                </View>
              )}
              <TextInput
                key={sourceId ?? "literal"}
                accessibilityLabel={
                  sourceId
                    ? gt`${{ provider: label }} API key reference`
                    : gt`${{ provider: label }} API key`
                }
                placeholder={
                  source?.referencePlaceholder ??
                  (key ? gt`Saved key · enter a new one to replace` : gt`API key`)
                }
                secureTextEntry={sourceId === null}
                autoCapitalize="none"
                autoCorrect={false}
                autoComplete="off"
                importantForAutofill="no"
                maxLength={4096}
                editable={!saving}
                returnKeyType="done"
                onSubmitEditing={submit}
                value={draft}
                onChangeText={setDraft}
                className="rounded-lg bg-background px-3 py-2 text-foreground"
              />
            </View>
          </ListSection>
        ) : null}
        {canManage || routed ? (
          <ListSection>
            {routed && !key && !canManage ? (
              <ListActionRow
                label={gt`Ask an administrator to add an ${{ provider: "OpenRouter" }} key`}
                disabled
                onPress={() => {}}
              />
            ) : (
              <ListActionRow
                label={
                  routed
                    ? isActive
                      ? gt`Save`
                      : gt`Save and enable`
                    : editing.enable
                      ? gt`Save and enable`
                      : gt`Save key`
                }
                loading={saving}
                disabled={routed ? !routedReady : !credential}
                onPress={submit}
              />
            )}
            {key && canManage ? (
              <Separated>
                <ListActionRow
                  tone="danger"
                  label={gt`Remove key`}
                  disabled={saving}
                  onPress={() =>
                    Dialog.confirm({
                      title: gt`Remove the ${{ provider: label }} key from ${{ environment: PADCODE }}?`,
                      message: gt`Dictation stops on every device until you add a key again.`,
                      confirmText: gt`Remove key`,
                      destructive: true,
                      onConfirm: () => void save(null),
                    })
                  }
                />
              </Separated>
            ) : null}
          </ListSection>
        ) : null}
        <ListSection>
          <ListActionRow label={gt`Back to providers`} disabled={saving} onPress={reset} />
        </ListSection>
      </>
    );
  })();
  return (
    <Sheet
      title={editing ? CLOUD_SPEECH_LABELS[editing.provider] : gt`Cloud providers`}
      onClose={onClose}
      dismissDisabled={saving}
    >
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-4 px-5 pt-2 pb-8"
      >
        {content}
      </ScrollView>
    </Sheet>
  );
}
