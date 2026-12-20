import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { useAtomValue } from "@effect/atom-react";
import { paddockQuestionsByThread } from "@t3tools/client-runtime/paddock-child-threads";
import {
  paddockInputMessage,
  paddockMessageView,
  paddockQueuedInputBlockedReasons,
  type PaddockQueuedInput,
  paddockQueuedInputs,
} from "@t3tools/client-runtime/paddock-timeline";
import {
  followUpWaitReason,
  queuedChatAttachments,
} from "@t3tools/client-runtime/padcode-follow-up-queue";
import { queuedRunEditBlockedReason } from "@t3tools/client-runtime/queued-run-edit";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { threadKey as paddockThreadKey } from "@t3tools/client-runtime/state/entities";
import { resolveUserMessagePresentation } from "@t3tools/client-runtime/user-message";
import type { ChatAttachment, EnvironmentId, ThreadId } from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { GestureHandlerRootView } from "react-native-gesture-handler";
import ReanimatedSwipeable, {
  type SwipeableMethods,
} from "react-native-gesture-handler/ReanimatedSwipeable";
import { useUniwindTheme } from "../../lib/useUniwindTheme";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { FilePreviewModal, type FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { SheetHeader } from "../../components/ui/SheetHeader";
import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { Menu } from "../../components/ui/Menu";
import { ScreenContent } from "../../components/ui/ScreenContent";
import { scopedThreadKey } from "../../lib/scopedEntities";
import { toPadcodeApiError } from "../../padcodeApi";
import { useMissingWorkspace } from "./useThreadWorkspace";
import { useQuietThreadShell } from "../../state/entities";
import {
  beginFollowUpEdit,
  removeFollowUp,
  resumeFollowUpQueue,
  sendFollowUpNow,
  useFollowUpQueue,
} from "../../state/followUpQueue";
import { useQueuedRunEdit } from "../../state/queued-run-edit";
import {
  PaddockQueueAttachmentThumbnails,
  QueueAttachmentThumbnails,
} from "./queuedAttachmentImages";
import { environmentThreadDetails, paddockThreadFacts } from "../../state/threads";
import { padcodeUserIdAtom } from "../../state/padcodeAuthState";
import {
  REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL,
  resolveThreadQueueRowControls,
} from "./threadQueueControlPresentation";
import { resolveUserMessageIntentBadge } from "./userMessageIntentBadge";
import { UserMessageName } from "./guestMessageStyle";

const REMOVE_ACTION_WIDTH = 76;
const NO_INPUTS: ReadonlyArray<PaddockQueuedInput> = [];

type QueueTarget = { readonly environmentId: EnvironmentId; readonly threadId: ThreadId };
type QueueAction = "steer" | "edit" | "remove";

type QueuedRunMessage = Parameters<typeof resolveUserMessagePresentation>[0] & {
  readonly senderThreadId?: ThreadId;
  readonly linkedSender?: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly title: string;
  };
};

/** Who sent a queued message, as its sent form shows it in the thread. */
function QueuedRunSender(props: {
  readonly environmentId: EnvironmentId;
  readonly message: QueuedRunMessage;
}) {
  const gt = useGT();
  const { attribution } = resolveUserMessagePresentation(props.message);
  const senderThreadId = attribution === "agent" ? props.message.senderThreadId : undefined;
  // A linked environment's agent sent it from a thread there.
  const linkedSender = attribution === "agent" ? props.message.linkedSender : undefined;
  const senderShell = useQuietThreadShell(
    linkedSender ?? (senderThreadId ? scopeThreadRef(props.environmentId, senderThreadId) : null),
  );
  const sender =
    attribution === "automation"
      ? {
          icon: "calendar.badge.clock" as const,
          label: gt`Automation`,
        }
      : attribution === "agent"
        ? {
            icon: "bubble.left.and.bubble.right" as const,
            label: senderShell?.title.trim() || linkedSender?.title.trim() || gt`Agent`,
          }
        : attribution === "t3code"
          ? { icon: null, label: gt`Sent by Padcode` }
          : null;
  if (sender === null) return null;
  return (
    <View className="flex-row items-center gap-1">
      {sender.icon ? (
        <SymbolView
          name={sender.icon}
          size={11}
          weight="medium"
          tintColorClassName="accent-foreground-muted"
          type="monochrome"
        />
      ) : null}
      <Text
        numberOfLines={1}
        className="min-w-0 shrink font-t3-medium text-2xs text-foreground-muted"
      >
        {sender.label}
      </Text>
    </View>
  );
}

export function ThreadQueueSheet({ route }: StaticScreenProps<QueueTarget>) {
  const theme = useUniwindTheme();
  const target = route.params;
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const gt = useGT();
  const m = useMessages();
  const queue = useFollowUpQueue(target.threadId);
  const viewerId = useAtomValue(padcodeUserIdAtom);
  const workspaceMissing = useMissingWorkspace(useQuietThreadShell(target)) !== null;
  const threadKey = scopedThreadKey(target.environmentId, target.threadId);
  const editing = useQueuedRunEdit(threadKey);
  const pendingRequests = useAtomValue(environmentThreadDetails.pendingRequestsAtom(target));
  // An open agent thread's questions and Paddock's own queue come from its timeline, as on the thread screen.
  const facts = useAtomValue(paddockThreadFacts.factsAtom(paddockThreadKey(target)));
  const paddockInputs = facts === null ? NO_INPUTS : paddockQueuedInputs(facts);
  const editBlockedReason = queuedRunEditBlockedReason(
    {
      openQuestionCount:
        facts?.session != null
          ? (paddockQuestionsByThread(facts.session.summary.pendingQuestions).get("main")?.length ??
            0)
          : (pendingRequests?.userInputs.length ?? 0),
    },
    m,
  );
  const [resuming, setResuming] = useState(false);
  const [busyMessageId, setBusyMessageId] = useState<string | null>(null);
  const [previewFile, setPreviewFile] = useState<FilePreviewSource | null>(null);
  const busyRef = useRef(false);
  const queuedMessages = queue.messages;
  const waitReason = followUpWaitReason(queue, facts?.session?.summary, m);
  const queuedCount = paddockInputs.length + queuedMessages.length;
  const rowTitle = (text: string, attachmentCount: number) =>
    text || (attachmentCount > 0 ? gt`Attachments` : gt`Queued message`);

  const hadQueuedMessages = useRef(queuedCount > 0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pops the navigator once the server-side queue empties after it had messages
  useEffect(() => {
    if (queuedCount > 0) {
      hadQueuedMessages.current = true;
      return;
    }
    if (hadQueuedMessages.current) navigation.goBack();
  }, [navigation, queuedCount]);

  const act = async (messageId: string, action: QueueAction) => {
    if (busyRef.current) return;
    if (!queuedMessages.some((message) => message.messageId === messageId)) return;
    if (action === "edit") {
      if (editBlockedReason !== null) return;
      void Haptics.selectionAsync();
      if (beginFollowUpEdit(threadKey, target.threadId, messageId)) navigation.goBack();
      return;
    }
    if (action === "steer" && workspaceMissing) return;
    busyRef.current = true;
    setBusyMessageId(messageId);
    void Haptics.selectionAsync();
    const failure = await (
      action === "remove"
        ? removeFollowUp(target.threadId, messageId)
        : sendFollowUpNow(target.threadId, messageId)
    ).then(
      () => null,
      (error: unknown) => toPadcodeApiError(error),
    );
    busyRef.current = false;
    setBusyMessageId(null);
    if (failure === null) return;
    Dialog.alert(
      action === "steer"
        ? m(msg("Could not send queued message"))
        : m(msg("Could not discard message")),
      failure.message || m(msg("Try again.")),
    );
  };

  const content = (
    <ScrollView
      nestedScrollEnabled
      className="flex-1"
      // UIKit must inset content beneath the floating translucent iOS header.
      contentInsetAdjustmentBehavior="automatic"
      contentContainerClassName="px-5 pb-6"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 16) + 8 }}
    >
      {queue.held && queuedMessages.length > 0 ? (
        <View className="gap-2 py-3">
          <Text className="text-sm text-foreground-muted">
            <T>Queue paused</T>
          </Text>
          <Button
            label={gt`Resume queue`}
            disabled={workspaceMissing || resuming || busyMessageId !== null}
            onPress={async () => {
              if (workspaceMissing || busyRef.current) return;
              busyRef.current = true;
              setResuming(true);
              const failure = await resumeFollowUpQueue(target.threadId).then(
                () => null,
                (error: unknown) => toPadcodeApiError(error),
              );
              busyRef.current = false;
              setResuming(false);
              if (failure !== null) {
                Dialog.alert(gt`Could not resume queue`, failure.message || gt`Try again.`);
              }
            }}
          />
        </View>
      ) : null}
      {editBlockedReason !== null && queuedMessages.length > 0 ? (
        <Text className="py-3 text-sm text-foreground-muted">{editBlockedReason}</Text>
      ) : null}
      {queuedCount === 0 ? (
        <Text className="pt-6 text-center text-sm text-foreground-muted">
          <T>No messages waiting in this queue.</T>
        </Text>
      ) : null}
      {paddockInputs.map(({ input, delivery }) => {
        const { attachments, ...view } = paddockInputMessage(input, m);
        const message = { role: "user", ...view };
        const { authorName } = resolveUserMessagePresentation(message, viewerId);
        return (
          <PaddockQueuedRow
            key={input.id}
            target={target}
            message={message}
            authorName={authorName}
            badge={
              delivery === "steer" ? resolveUserMessageIntentBadge("steer", "pending", m) : null
            }
            hint={paddockQueuedInputBlockedReasons(delivery, m).sendNow}
            attachments={attachments}
            title={rowTitle(
              resolveThreadQueueRowControls({
                busy: true,
                canPromoteToSteer: false,
                canSendNow: false,
                text: message.text,
              }).displayText,
              attachments.length,
            )}
            onPressPreview={setPreviewFile}
          />
        );
      })}
      {waitReason !== null ? (
        <Text className="pt-3 text-sm text-foreground-muted">{waitReason}</Text>
      ) : null}
      {queuedMessages.map(({ messageId, attachments, sending, ...queued }, queueIndex) => {
        const index = paddockInputs.length + queueIndex;
        const { text, context } = paddockMessageView(queued.text, queued.metadata);
        const message: QueuedRunMessage = { role: "user", text, ...(context ? { context } : {}) };
        const controls = resolveThreadQueueRowControls({
          busy: busyMessageId !== null || sending,
          canPromoteToSteer: false,
          canSendNow: !workspaceMissing,
          editBlocked: editBlockedReason !== null,
          isEditing: editing?.messageId === messageId,
          isGuestMessage: message.context?.guest !== undefined,
          text,
        });
        const title = rowTitle(controls.displayText, attachments.length);
        return (
          <View key={messageId} className="flex-row items-center border-b border-border bg-sheet">
            <QueueRowSwipeable
              enabled={busyMessageId === null && controls.canDismiss}
              background={theme["--color-sheet"]}
              onRemove={() => void act(messageId, "remove")}
            >
              <View className="flex-row items-center">
                <Menu
                  accessibilityLabel={gt`Actions for queued message ${{ number: index + 1 }}`}
                  shouldOpenOnLongPress
                  style={{ flex: 1 }}
                  actions={[
                    {
                      id: "steer",
                      title: gt`Send now`,
                      attributes: { disabled: !controls.canSend },
                      image: "arrow.up",
                    },
                    {
                      id: "edit",
                      title: gt({ context: "verb, menu action" })`Edit`,
                      attributes: { disabled: !controls.canEdit },
                      image: "pencil",
                    },
                    {
                      id: "remove",
                      title: gt({ context: "verb, menu action" })`Remove`,
                      attributes: { disabled: !controls.canDismiss, destructive: true },
                    },
                  ]}
                  onPressAction={({ nativeEvent }) =>
                    void act(messageId, nativeEvent.event as QueueAction)
                  }
                >
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={title}
                    accessibilityHint={
                      controls.canEdit
                        ? gt`Opens this message in the composer for editing`
                        : (editBlockedReason ?? undefined)
                    }
                    disabled={!controls.canEdit}
                    onPress={() => void act(messageId, "edit")}
                    className="min-h-14 flex-row items-center gap-2.5 py-2.5 active:opacity-70"
                  >
                    <QueueAttachmentThumbnails
                      sessionId={target.threadId}
                      messageId={messageId}
                      updatedAt={queued.updatedAt}
                      attachments={queuedChatAttachments({ messageId, attachments, ...queued })}
                      onPressPreview={setPreviewFile}
                    />
                    <QueuedRunSummary
                      environmentId={target.environmentId}
                      message={message}
                      title={title}
                      muted={controls.isEditing}
                    />
                    {controls.isEditing ? (
                      <Text className="shrink-0 text-2xs uppercase tracking-wide text-primary">
                        {gt({
                          context: "status badge on the queued message being edited",
                        })`Editing`}
                      </Text>
                    ) : null}
                  </Pressable>
                </Menu>
                {/* Outside the edit row and full row height, so a near miss never opens the editor. */}
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Send now, queued message ${{ number: index + 1 }}`}
                  disabled={!controls.canSend}
                  onPress={() => void act(messageId, "steer")}
                  className="shrink-0 justify-center self-stretch pl-4 active:opacity-70 disabled:opacity-40"
                >
                  <View className="min-h-9 flex-row items-center gap-1.5 rounded-full bg-primary px-4">
                    <SymbolView
                      name="arrow.up"
                      size={13}
                      tintColorClassName="accent-primary-foreground"
                    />
                    <Text className="font-t3-medium text-sm text-primary-foreground">
                      <T>Send now</T>
                    </Text>
                  </View>
                </Pressable>
              </View>
            </QueueRowSwipeable>
          </View>
        );
      })}
    </ScrollView>
  );

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <View collapsable={false} className="flex-1 bg-sheet">
        <SheetHeader
          title={gt({ context: "title of the queued messages sheet" })`Queued`}
          onClose={() => navigation.goBack()}
        />
        <ScreenContent>{content}</ScreenContent>
      </View>
      <FilePreviewModal source={previewFile} onRequestClose={() => setPreviewFile(null)} />
    </GestureHandlerRootView>
  );
}

function QueuedRunSummary(props: {
  readonly environmentId: EnvironmentId;
  readonly message: QueuedRunMessage;
  readonly authorName?: string | undefined;
  readonly title: string;
  readonly muted: boolean;
  readonly badge?: string;
}) {
  return (
    <View className="min-w-0 flex-1 gap-0.5">
      {props.badge === undefined ? null : (
        <View className="flex-row items-center gap-1">
          <SymbolView
            name="arrow.uturn.forward"
            size={11}
            weight="medium"
            tintColorClassName="accent-foreground-muted"
            type="monochrome"
          />
          <Text
            numberOfLines={1}
            className="min-w-0 shrink font-t3-medium text-2xs text-foreground-muted"
          >
            {props.badge}
          </Text>
        </View>
      )}
      {props.authorName !== undefined ? <UserMessageName name={props.authorName} /> : null}
      <QueuedRunSender environmentId={props.environmentId} message={props.message} />
      <Text
        className={props.muted ? "text-sm text-foreground-muted" : "text-sm text-foreground"}
        numberOfLines={1}
      >
        {props.message.context?.guest === undefined ? null : (
          <Text className="font-t3-medium text-adaptive-fuchsia-600-300">
            {`${props.message.context.guest.name}  `}
          </Text>
        )}
        {props.title}
      </Text>
    </View>
  );
}

/** An input Paddock itself holds: listed, with nothing to act on. */
function PaddockQueuedRow(props: {
  readonly target: QueueTarget;
  readonly message: QueuedRunMessage;
  readonly authorName: string | undefined;
  readonly badge: ReturnType<typeof resolveUserMessageIntentBadge>;
  readonly hint: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly title: string;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}) {
  return (
    <View
      accessible
      accessibilityLabel={
        props.authorName === undefined ? props.title : `${props.authorName}: ${props.title}`
      }
      accessibilityHint={props.badge?.accessibilityLabel ?? props.hint}
      className="min-h-14 flex-row items-center gap-2.5 border-b border-border bg-sheet py-2.5"
    >
      <PaddockQueueAttachmentThumbnails
        environmentId={props.target.environmentId}
        threadId={props.target.threadId}
        attachments={props.attachments}
        onPressPreview={props.onPressPreview}
      />
      <QueuedRunSummary
        environmentId={props.target.environmentId}
        message={props.message}
        authorName={props.authorName}
        title={props.title}
        muted={false}
        {...(props.badge === null ? {} : { badge: props.badge.label })}
      />
    </View>
  );
}

function QueueRowSwipeable(props: {
  readonly enabled: boolean;
  readonly background: string;
  readonly onRemove: () => void;
  readonly children: React.ReactNode;
}) {
  const swipeableRef = useRef<SwipeableMethods | null>(null);
  const gt = useGT();
  const m = useMessages();
  return (
    <ReanimatedSwipeable
      ref={swipeableRef}
      enabled={props.enabled}
      friction={2}
      rightThreshold={40}
      overshootRight={false}
      // Require a clearly sideways swipe to avoid competing with sheet scroll.
      failOffsetY={[-12, 12]}
      containerStyle={{ backgroundColor: props.background, flex: 1 }}
      childrenContainerStyle={{ backgroundColor: props.background }}
      onSwipeableOpen={(direction) => {
        if (direction !== "right") return;
        swipeableRef.current?.close();
        props.onRemove();
      }}
      renderRightActions={() => (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={m(REMOVE_QUEUED_MESSAGE_ACCESSIBILITY_LABEL)}
          disabled={!props.enabled}
          onPress={() => {
            swipeableRef.current?.close();
            props.onRemove();
          }}
          className="items-center justify-center bg-danger active:opacity-70 disabled:opacity-40"
          style={{ width: REMOVE_ACTION_WIDTH }}
        >
          <SymbolView name="trash" size={16} tintColorClassName="accent-danger-foreground" />
          <Text className="pt-1 text-2xs font-t3-medium text-danger-foreground">
            {gt({ context: "verb, menu action" })`Remove`}
          </Text>
        </Pressable>
      )}
    >
      {props.children}
    </ReanimatedSwipeable>
  );
}
