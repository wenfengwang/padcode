import { useNavigation } from "@react-navigation/native";
import {
  sandboxProviderCopy,
  sandboxProviderRefusal,
  useSandboxProviders,
} from "@t3tools/client-runtime/padcode-servers";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import type { SandboxProviderOption } from "@t3tools/padcode-api/contract/agents";
import { useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Platform, View } from "react-native";
import { useResolveClassNames } from "uniwind";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { ErrorBanner } from "../../components/ui/ErrorBanner";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRowLayout } from "../../components/ui/ListRowLayout";
import { ListSection } from "../../components/ui/ListSection";
import { RadioIndicator } from "../../components/ui/RadioIndicator";
import { RowPressable } from "../../components/ui/RowPressable";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { cn } from "../../lib/cn";
import { padcodeServers, toPadcodeApiError } from "../../padcodeApi";
import { createAgentOn } from "../../state/agentCommands";
import { usePadcodeAuth } from "../../state/padcodeAuthState";

export function NewServerScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const auth = usePadcodeAuth();
  if (auth.status === "signedIn") return <NewServerForm key={auth.me.userId} />;
  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`New server`}
        onClose={() => navigation.goBack()}
        closeAccessibilityLabel={gt`Cancel`}
      />
      <Text className="px-5 py-6 text-base text-foreground-muted">{gt`Not signed in`}</Text>
    </View>
  );
}

type Failure = { readonly provider: string; readonly code: string; readonly message: string };

function NewServerForm() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { providers, inUse, selected, select, status, reload } =
    useSandboxProviders(padcodeServers);
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- records unmount so a create that settles after this form is gone neither updates it nor navigates
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const trimmedName = name.trim();
  const choice = status === "ready" ? selected : null;
  const canCreate = !submitting && trimmedName !== "" && choice !== null;
  const refusal = failure === null ? null : sandboxProviderRefusal(failure.code, m);
  const providerRefusal = refusal !== null && failure?.provider === selected?.id ? refusal : null;
  const createFailure = failure !== null && refusal === null ? failure.message : null;
  const nameCounts = new Map<string, number>();
  for (const provider of [...providers, ...inUse]) {
    nameCounts.set(provider.name, (nameCounts.get(provider.name) ?? 0) + 1);
  }
  const detail = (provider: SandboxProviderOption) =>
    (nameCounts.get(provider.name) ?? 0) > 1 && provider.id !== provider.name ? provider.id : null;

  const submit = async () => {
    if (choice === null || trimmedName === "" || submittingRef.current) return;
    const provider = choice.id;
    submittingRef.current = true;
    setSubmitting(true);
    setFailure(null);
    const result = await createAgentOn(trimmedName, provider);
    if (!mountedRef.current) return;
    if (result._tag === "Success") {
      if (navigation.isFocused()) navigation.goBack();
      return;
    }
    const error = toPadcodeApiError(squashAtomCommandFailure(result));
    submittingRef.current = false;
    setSubmitting(false);
    setFailure({ provider, code: error.code, message: error.message });
  };
  const changeName = (value: string) => {
    setName(value);
    if (refusal === null) setFailure(null);
  };
  const choose = (id: string) => {
    if (submittingRef.current) return;
    setFailure(null);
    select(id);
  };
  const refresh = () => {
    if (submittingRef.current) return;
    setFailure(null);
    reload();
  };

  const retry = (
    <View className="border-t border-border-subtle">
      <ListActionRow
        icon="arrow.clockwise"
        label={m(sandboxProviderCopy.retry)}
        disabled={submitting}
        onPress={refresh}
      />
    </View>
  );

  return (
    <View className="flex-1 bg-screen">
      <AppBar
        title={gt`New server`}
        onClose={() => navigation.goBack()}
        closeAccessibilityLabel={gt`Cancel`}
        confirm={{
          label: gt`Create server`,
          onPress: () => void submit(),
          disabled: !canCreate,
          loading: submitting,
        }}
      />
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 py-6"
      >
        {createFailure ? <ErrorBanner message={createFailure} /> : null}
        <ListSection title={gt`Server name`}>
          <AppTextInput
            accessibilityLabel={gt`Server name`}
            placeholder={gt`Enter a name`}
            value={name}
            onChangeText={changeName}
            editable={!submitting}
            maxLength={64}
            autoFocus
            autoCorrect={false}
            autoComplete="off"
            returnKeyType="done"
            onSubmitEditing={() => void submit()}
            className="rounded-none border-0 bg-transparent px-4"
          />
        </ListSection>
        <ListSection
          title={m(sandboxProviderCopy.label)}
          footer={
            status === "ready" && providers.length > 0 && selected === null
              ? m(sandboxProviderCopy.placeholder)
              : undefined
          }
        >
          {providers.map((provider, index) => (
            <SandboxProviderRow
              key={provider.id}
              provider={provider}
              detail={detail(provider)}
              selected={provider.id === selected?.id}
              disabled={submitting || status !== "ready"}
              separated={index > 0}
              onPress={() => choose(provider.id)}
            />
          ))}
          {status === "loading" ? (
            <View className={cn(providers.length > 0 && "border-t border-border-subtle")}>
              <ListRowLayout
                label={gt`Loading…`}
                accessory={<AppActivityIndicator colorClassName="accent-icon" />}
              />
            </View>
          ) : status === "error" ? (
            <>
              <View className={cn(providers.length > 0 && "border-t border-border-subtle")}>
                <ListRowLayout
                  icon="exclamationmark.triangle"
                  tone="danger"
                  label={m(sandboxProviderCopy.loadFailed)}
                />
              </View>
              {retry}
            </>
          ) : providers.length === 0 && inUse.length === 0 ? (
            <>
              <ListRowLayout label={m(sandboxProviderCopy.empty)} />
              {retry}
            </>
          ) : providerRefusal || providers.length === 0 ? (
            <View className={cn(providers.length > 0 && "border-t border-border-subtle")}>
              <ListActionRow
                icon="arrow.clockwise"
                label={gt`Refresh`}
                disabled={submitting}
                onPress={refresh}
              />
            </View>
          ) : null}
        </ListSection>
        {providerRefusal ? <ErrorBanner message={providerRefusal} /> : null}
        {inUse.length > 0 ? (
          <ListSection title={m(sandboxProviderCopy.notAvailable)}>
            {inUse.map((provider, index) => (
              <SandboxProviderRow
                key={provider.id}
                provider={provider}
                detail={detail(provider)}
                selected={false}
                disabled
                separated={index > 0}
                onPress={() => choose(provider.id)}
              />
            ))}
          </ListSection>
        ) : null}
      </ScreenScrollView>
    </View>
  );
}

function SandboxProviderRow(props: {
  readonly provider: SandboxProviderOption;
  readonly detail: string | null;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly separated: boolean;
  readonly onPress: () => void;
}) {
  const m = useMessages();
  const rippleStyle = useResolveClassNames("bg-subtle-strong");
  const badge = props.provider.inUse
    ? m(sandboxProviderCopy.inUse)
    : props.provider.default
      ? m(sandboxProviderCopy.default)
      : null;
  return (
    <RowPressable
      accessibilityRole="radio"
      accessibilityLabel={[props.provider.name, badge, props.detail].filter(Boolean).join(", ")}
      accessibilityState={{ checked: props.selected, disabled: props.disabled }}
      disabled={props.disabled}
      onPress={props.onPress}
      android_ripple={{ color: rippleStyle.backgroundColor }}
      unstable_pressDelay={Platform.OS === "android" ? 50 : undefined}
      className={cn("bg-grouped-card", props.separated && "border-t border-border-subtle")}
    >
      <View
        className={cn(
          "min-h-14 flex-row items-center gap-3 px-4 py-3",
          props.disabled && "opacity-45",
        )}
      >
        <View className="min-w-0 flex-1 gap-1">
          <Text textRole="body" numberOfLines={1} className="text-foreground">
            {props.provider.name}
          </Text>
          {props.detail ? (
            <Text
              textRole="footnote"
              numberOfLines={1}
              ellipsizeMode="middle"
              className="text-foreground-muted"
            >
              {props.detail}
            </Text>
          ) : null}
        </View>
        {badge ? (
          <View
            className={cn(
              "rounded-md px-1.5 py-0.5",
              props.provider.inUse ? "bg-subtle-strong" : "bg-primary/10",
            )}
          >
            <Text
              className={cn(
                "text-3xs font-t3-bold",
                props.provider.inUse ? "text-foreground-muted" : "text-primary-text",
              )}
            >
              {badge}
            </Text>
          </View>
        ) : null}
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          className="size-6 items-center justify-center"
        >
          {Platform.OS === "android" ? (
            <RadioIndicator selected={props.selected} />
          ) : props.selected ? (
            <SymbolView
              name="checkmark"
              size={18}
              tintColorClassName="accent-primary-text"
              type="monochrome"
              weight="semibold"
            />
          ) : null}
        </View>
      </View>
    </RowPressable>
  );
}
