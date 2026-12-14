import { T, useGT, useLocale, Var } from "gt-react-native";
import { useNavigation } from "@react-navigation/native";
import {
  AuthSettingsWriteScope,
  type EnvironmentId,
  type EnvironmentSpeechModel,
  type EnvironmentSpeechStatus,
} from "@t3tools/contracts";
import { speechModelDownloadPercent } from "@t3tools/shared/speech";
import { type ReactNode } from "react";
import { Platform, Text as NativeText, View } from "react-native";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListChoiceRow } from "../../components/ui/ListChoiceRow";
import { ListRow } from "../../components/ui/ListRow";
import { Progress } from "../../components/ui/Progress";
import { formatBytes } from "../../lib/formatBytes";
import { useEnvironmentScope } from "../../state/session";

const isDownloading = (model: EnvironmentSpeechModel) =>
  model.state === "downloading" || model.state === "verifying";

export function useVoiceModels(environmentId: EnvironmentId, label: string) {
  const canManage = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  return {
    connection: null,
    status: null as EnvironmentSpeechStatus | null,
    models: [] as readonly EnvironmentSpeechModel[],
    loading: false,
    canManage,
    requested: null as string | null,
    busy: false,
    downloading: false,
    label,
    download: (_model: EnvironmentSpeechModel) => {},
    select: (_model: EnvironmentSpeechModel) => {},
    cancel: (_model: EnvironmentSpeechModel) => {},
  };
}

export type VoiceModels = ReturnType<typeof useVoiceModels>;

const languageNames = new Map<string, Intl.DisplayNames>();
function languageLabel(code: string, locale: string) {
  if (typeof Intl.DisplayNames !== "function") return code.toUpperCase();
  let names = languageNames.get(locale);
  if (!names)
    languageNames.set(locale, (names = new Intl.DisplayNames([locale], { type: "language" })));
  return names.of(code) ?? code.toUpperCase();
}

function ModelStats(props: { readonly model: EnvironmentSpeechModel; readonly language: string }) {
  const { model, language } = props;
  const locale = useLocale();
  const data = model.benchmark;
  const code = !data
    ? undefined
    : data.accuracy[language]
      ? language
      : (model.languages.find((candidate) => data.accuracy[candidate]) ?? model.languages[0]);
  const score = code ? data?.accuracy[code] : undefined;
  const parts: ReadonlyArray<readonly [string, ReactNode]> = [
    ...(code && score
      ? ([
          [
            "score",
            <T key="score">
              <Var>{languageLabel(code, locale)}</Var>{" "}
              <Text className="font-t3-medium text-foreground">
                <Var>{score.grade}</Var>
              </Text>{" "}
              (<Var>{score.errorPercent}</Var>% error)
            </T>,
          ],
        ] as const)
      : []),
    ...(data && data.secondsPer30s.accelerated !== null
      ? ([
          [
            "speed",
            <>
              <Text className="font-t3-medium text-foreground">
                {Number(data.secondsPer30s.accelerated.toFixed(2))} s
              </Text>{" "}
              / 30 s
            </>,
          ],
        ] as const)
      : []),
    // A single-language model's score already names its language.
    ...(model.languages.length > 1
      ? ([
          [
            "languages",
            <>
              <SymbolView
                name="globe"
                size={13}
                tintColorClassName="accent-icon-muted"
                type="monochrome"
                weight="regular"
              />{" "}
              {model.languages.length}
            </>,
          ],
        ] as const)
      : score
        ? []
        : ([["languages", languageLabel(model.languages[0] ?? "", locale)]] as const)),
    ["size", formatBytes(model.size)],
  ];
  return (
    <Text textRole="footnote" className="text-foreground-muted tabular-nums">
      {parts.map(([key, part], index) => (
        // Plain Text inherits the muted footnote style; AppText would reset it.
        <NativeText key={key}>
          {index > 0 ? " · " : null}
          {part}
        </NativeText>
      ))}
    </Text>
  );
}

function DownloadedGlyph() {
  return (
    <View className="size-6">
      <SymbolView
        name="tray.and.arrow.down"
        size={Platform.OS === "android" ? 24 : 22}
        tintColorClassName="accent-icon"
        type="monochrome"
        weight="regular"
      />
      <View className="absolute -right-1.5 -bottom-1 size-3.5 items-center justify-center rounded-full bg-primary ring-2 ring-grouped-card">
        <SymbolView
          name="checkmark"
          size={9}
          tintColorClassName="accent-primary-foreground"
          type="monochrome"
          weight="bold"
        />
      </View>
    </View>
  );
}

export function VoiceModelRow(props: {
  readonly model: EnvironmentSpeechModel;
  readonly voice: VoiceModels;
  readonly separated: boolean;
  /** The language whose benchmark score to show, when the model has one. */
  readonly language: string;
}) {
  const gt = useGT();
  const { model, voice, separated } = props;
  const meta = <ModelStats model={model} language={props.language} />;
  if (model.state === "installed")
    return (
      <ListChoiceRow
        leading={<DownloadedGlyph />}
        label={model.name}
        description={model.description}
        meta={meta}
        selected={model.active}
        separated={separated}
        disabled={!voice.canManage || voice.busy || voice.downloading}
        onPress={() => voice.select(model)}
      />
    );
  const percent =
    model.downloaded === undefined
      ? undefined
      : speechModelDownloadPercent(model.downloaded, model.size);
  if (isDownloading(model) || voice.requested === model.id)
    return (
      <View className={separated ? "border-t border-border-subtle" : ""}>
        <ListActionRow
          icon="xmark"
          label={model.name}
          description={
            model.state === "verifying"
              ? gt`Verifying download…`
              : gt`${{ percent: percent ?? 0 }}% downloaded · Tap to cancel`
          }
          disabled={!voice.canManage || voice.busy}
          onPress={() => voice.cancel(model)}
        />
        <Progress
          className="bg-grouped-card px-4 pb-3"
          percent={model.state === "verifying" ? undefined : percent}
          label={gt`${{ model: model.name }} download progress`}
        />
      </View>
    );
  return (
    <View className={separated ? "border-t border-border-subtle" : ""}>
      <ListActionRow
        icon="tray.and.arrow.down"
        label={model.name}
        description={model.description}
        meta={meta}
        disabled={!voice.canManage || voice.busy || voice.downloading}
        onPress={() => voice.download(model)}
      />
    </View>
  );
}

/** The environment's local-model method: chosen by its mark, opens the model list. */
export function LocalModelChoice(props: {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly selected: boolean;
  readonly onSelect: () => void;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const voice = useVoiceModels(props.environmentId, props.label);
  const { status } = voice;
  const open = () =>
    navigation.navigate("SettingsVoiceModels", { environmentId: props.environmentId });
  if (!voice.connection || !status || !status.supported)
    return (
      <ListChoiceRow
        label={gt`Local model`}
        description={
          !voice.connection
            ? gt`Not available on this environment`
            : status?.supported === false
              ? status.reason
              : gt`Checking…`
        }
        selected={props.selected}
        disabled
        onPress={() => {}}
      />
    );

  const active = status.state === "missing-model" ? null : status;
  const pending = voice.models.find(isDownloading);
  return (
    <ListRow
      label={active?.model ?? gt`Local model`}
      description={
        pending
          ? pending.state === "verifying"
            ? gt`Verifying ${{ model: pending.name }}…`
            : gt`Downloading ${{ model: pending.name }} · ${{ percent: speechModelDownloadPercent(pending.downloaded ?? 0, pending.size) }}%`
          : active
            ? gt`Local model · ${{ size: formatBytes(active.size) }}`
            : voice.canManage
              ? gt`No model installed · Choose one to download`
              : gt`No model installed · Add one using ${{ product: "Padcode" }} on ${{ environment: props.label }}`
      }
      selected={props.selected}
      onPress={() => {
        if (!props.selected) props.onSelect();
        // Switching to an installed model needs no further step.
        if (props.selected || !active) open();
      }}
    />
  );
}
