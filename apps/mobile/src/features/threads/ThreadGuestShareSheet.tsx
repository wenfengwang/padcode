import { useAtomValue } from "@effect/atom-react";
import { useNavigation, usePreventRemove, type StaticScreenProps } from "@react-navigation/native";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { paddockSessionIdOf } from "@t3tools/client-runtime/paddock-child-threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { Share as GuestLink } from "@t3tools/padcode-api/contract/shares";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useMemo, useState } from "react";
import { Platform, ScrollView, Share, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppBar } from "../../components/ui/AppBar";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { useDeadlinePassed } from "../../lib/clock";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { NativeStackScreenOptions } from "../../native/StackHeader";
import { isPadcodeApiError, padcodeShares } from "../../padcodeApi";
import { refreshSessionShares, sessionSharesAtom } from "../../state/guestShares";
import { environmentThreadDetails } from "../../state/threads";
import { useThreadGuestShare } from "./ThreadGuestShareBar";
import { useCanShareWithGuest } from "./useCanShareWithGuest";

const TITLE = msg("Share with guest");
const COPY_FEEDBACK_DURATION_MS = 1200;
const PENDING_MESSAGES_NOTICE = msg(
  "Send or dismiss pending guest messages in the session before creating a new link.",
);

type CreateState =
  | { readonly status: "idle" }
  | { readonly status: "creating" }
  | { readonly status: "created"; readonly url: string; readonly share: GuestLink }
  | { readonly status: "failed"; readonly message: string };

type GuestShareTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };

export function ThreadGuestShareSheet({ route }: StaticScreenProps<GuestShareTarget>) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { environmentId, threadId } = route.params;
  const threadRef = useMemo(
    () => scopeThreadRef(environmentId, threadId),
    [environmentId, threadId],
  );
  const sessionId = paddockSessionIdOf(threadId);
  // Until the session's links are read, an active link is unknown and a new link would end it
  // without the warning.
  const shares = useAtomValue(sessionSharesAtom(sessionId));
  const sharesLoaded = AsyncResult.isSuccess(shares);
  const sharesLoadError = AsyncResult.isFailure(shares) ? Cause.squash(shares.cause) : null;
  const newestShare = sharesLoaded ? (shares.value[0] ?? null) : null;
  const shareExpired = useDeadlinePassed(
    newestShare === null ? null : Date.parse(newestShare.expiresAt),
  );
  const activeShare = shareExpired ? null : newestShare;
  const guestShare = useThreadGuestShare(threadRef);
  const hasPendingMessages =
    guestShare?.messages.some((message) => message.status === "pending") ?? false;
  const threadDeleted = useAtomValue(
    environmentThreadDetails.statusAtom(threadRef),
    (status) => status === "deleted",
  );
  const canCreate = useCanShareWithGuest(environmentId);
  const [state, setState] = useState<CreateState>({ status: "idle" });
  const [copiedAtMs, setCopiedAtMs] = useState<number | null>(null);
  const copyFeedbackEnded = useDeadlinePassed(
    copiedAtMs === null ? null : copiedAtMs + COPY_FEEDBACK_DURATION_MS,
  );
  const copied = copiedAtMs !== null && !copyFeedbackEnded;
  const creating = state.status === "creating";
  const close = () => navigation.goBack();
  // The link is shown only once, so any dismiss mid-request (swipe, header, Android back) would lose it.
  usePreventRemove(creating, () => {});

  const create = async () => {
    if (hasPendingMessages) {
      Dialog.alert(gt`Guest messages are waiting`, m(PENDING_MESSAGES_NOTICE));
      return;
    }
    setState({ status: "creating" });
    try {
      const share = await padcodeShares.replace(sessionId);
      setState({ status: "created", url: share.url, share });
    } catch (error) {
      setState({
        status: "failed",
        message: isPadcodeApiError(error) ? error.message : gt`Could not create a guest link.`,
      });
    }
    refreshSessionShares(sessionId);
  };

  const copy = async (url: string) => {
    if (!(await tryCopyTextWithHaptic(url, { target: "guest link" }))) {
      Dialog.alert(gt`Could not copy`, gt`Try again.`);
      return;
    }
    setCopiedAtMs(Date.now());
  };

  const share = (url: string) => {
    // Android ignores `url`; iOS turns a `message` URL into plain text instead of a link preview.
    Share.share(Platform.OS === "ios" ? { url } : { message: url }).catch((cause: unknown) => {
      console.error("Failed to share guest link.", cause);
      Dialog.alert(gt`Could not share the link`, gt`Copy it instead.`);
    });
  };

  const createdShareExpired = useDeadlinePassed(
    state.status === "created" ? Date.parse(state.share.expiresAt) : null,
  );
  // A link made since (on another device) replaced this one.
  const createdLink =
    state.status === "created" &&
    !createdShareExpired &&
    !threadDeleted &&
    (activeShare === null || Date.parse(activeShare.createdAt) <= Date.parse(state.share.createdAt))
      ? state
      : null;

  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      contentInsetAdjustmentBehavior={Platform.OS === "ios" ? "automatic" : "never"}
      contentContainerClassName="gap-5 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {createdLink !== null ? (
        <>
          <View className="gap-2">
            <View className="rounded-2xl border border-input-border bg-input px-3.5 py-3">
              <Text selectable numberOfLines={3} className="text-sm text-foreground">
                {createdLink.url}
              </Text>
            </View>
            <Text className="px-1 text-xs text-foreground-muted">
              <T>Anyone with the link can read the session until it expires in 24 hours.</T>
            </Text>
          </View>
          <View className="flex-row gap-3">
            <View className="flex-1">
              <Button
                label={copied ? gt`Copied` : gt`Copy`}
                icon={copied ? "checkmark" : "doc.on.doc"}
                fullWidth
                onPress={() => void copy(createdLink.url)}
              />
            </View>
            <View className="flex-1">
              <Button
                label={gt`Share`}
                icon="square.and.arrow.up"
                tone="primary"
                fullWidth
                onPress={() => share(createdLink.url)}
              />
            </View>
          </View>
        </>
      ) : (
        <>
          <View className="flex-row gap-3">
            <View className="size-10 items-center justify-center rounded-full border border-border bg-card">
              <SymbolView
                name="person.badge.plus"
                size={18}
                tintColorClassName="accent-foreground"
              />
            </View>
            <Text className="min-w-0 flex-1 text-sm leading-normal text-foreground-secondary">
              <T>
                The guest sees the session as you do, including command output and the agent's
                reasoning, without signing in. Files, terminal and git stay with you.
              </T>
            </Text>
          </View>
          <View className="gap-1.5">
            {!sharesLoaded ? (
              <Text className="text-sm text-foreground-muted">
                {threadDeleted
                  ? gt`This session was deleted.`
                  : isPadcodeApiError(sharesLoadError)
                    ? sharesLoadError.message
                    : gt`Checking for an active link…`}
              </Text>
            ) : activeShare !== null ? (
              <Text className="text-sm text-foreground">
                {guestShare?.guestName != null
                  ? gt`${{ name: guestShare.guestName }} is a guest. A new link ends their access.`
                  : gt`A guest link is active. A new link ends the current one.`}
              </Text>
            ) : (
              <Text className="text-sm text-foreground">
                <T>Anyone with the link can read the session until it expires in 24 hours.</T>
              </Text>
            )}
            {hasPendingMessages ? (
              <Text className="text-sm text-foreground-muted">{m(PENDING_MESSAGES_NOTICE)}</Text>
            ) : null}
            {state.status === "failed" ? (
              <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
                {state.message}
              </Text>
            ) : null}
          </View>
          <Button
            label={
              creating
                ? gt`Creating link…`
                : state.status === "failed"
                  ? gt`Try again`
                  : activeShare !== null
                    ? gt`Create new link`
                    : gt`Create link`
            }
            tone="primary"
            fullWidth
            loading={creating}
            disabled={!canCreate || !sharesLoaded || hasPendingMessages}
            onPress={() => void create()}
          />
        </>
      )}
    </ScrollView>
  );

  if (Platform.OS === "ios") {
    return (
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader
          presentation="native"
          title={m(TITLE)}
          onClose={close}
          dismissDisabled={creating}
        />
        {content}
      </View>
    );
  }

  return (
    <View collapsable={false} className="flex-1 bg-header">
      <NativeStackScreenOptions options={{ sheetCornerRadius: 28 }} />
      <AppBar sheet title={m(TITLE)} hideBottomBorder onBack={close} />
      <ScreenContent>{content}</ScreenContent>
    </View>
  );
}
