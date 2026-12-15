import { Button } from "../../components/ui/Button";
import type { ChatAttachment } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { Pressable, ScrollView, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import { queuedAttachmentIndex } from "@t3tools/client-runtime/padcode-follow-up-queue";
import { queuedAttachmentImageSource } from "../../state/followUpQueue";
import { QueuedAttachmentImage, useQueuedImageLoad } from "./queuedAttachmentImages";

export function ComposerQueuedEditBanner(props: {
  readonly saving: boolean;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  return (
    <View className="flex-row items-center gap-2 px-4 pb-2">
      <SymbolView name="pencil" size={12} tintColorClassName="accent-foreground-muted" />
      <Text className="min-w-0 flex-1 text-xs text-foreground-muted" numberOfLines={1}>
        <T>Editing queued message</T>
      </Text>
      <Button
        label={gt`Cancel`}
        tone="text"
        accessibilityLabel={gt`Cancel editing queued message`}
        disabled={props.saving}
        onPress={props.onCancel}
      />
    </View>
  );
}

export function ComposerQueuedEditAttachments(props: {
  readonly sessionId: string;
  readonly messageId: string;
  readonly updatedAt: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly disabled: boolean;
  readonly onRemove: (attachmentId: string) => void;
}) {
  if (props.attachments.length === 0) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="always"
      className="grow-0"
      contentContainerClassName="flex-row items-center gap-2"
    >
      {props.attachments.map((attachment) => (
        <QueuedEditAttachmentChip
          key={attachment.id}
          sessionId={props.sessionId}
          messageId={props.messageId}
          updatedAt={props.updatedAt}
          attachment={attachment}
          disabled={props.disabled}
          onRemove={props.onRemove}
        />
      ))}
    </ScrollView>
  );
}

function QueuedEditAttachmentChip(props: {
  readonly sessionId: string;
  readonly messageId: string;
  readonly updatedAt: string;
  readonly attachment: ChatAttachment;
  readonly disabled: boolean;
  readonly onRemove: (attachmentId: string) => void;
}) {
  const gt = useGT();
  const { attachment } = props;
  const image =
    attachment.type === "image"
      ? queuedAttachmentImageSource(
          props.sessionId,
          props.messageId,
          queuedAttachmentIndex(attachment.id),
          props.updatedAt,
        )
      : null;
  const load = useQueuedImageLoad(image?.cacheKey ?? null);

  return (
    <View className="max-w-[180px] flex-row items-center gap-2 rounded-xl border border-border bg-card py-1 pl-1 pr-2">
      {image !== null && load.failed ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Retry`}
          hitSlop={6}
          onPress={load.retry}
        >
          <QueuedAttachmentImage source={image} borderRadius={6} failed onError={load.onError} />
        </Pressable>
      ) : image !== null ? (
        <QueuedAttachmentImage
          source={image}
          borderRadius={6}
          failed={false}
          onError={load.onError}
        />
      ) : (
        <View className="h-6 w-6 items-center justify-center rounded-md bg-subtle">
          <SymbolView name="doc" size={12} tintColorClassName="accent-icon-subtle" />
        </View>
      )}
      <Text className="min-w-0 shrink text-xs text-foreground" numberOfLines={1}>
        {attachment.name}
      </Text>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={gt`Remove ${{ name: attachment.name }}`}
        disabled={props.disabled}
        hitSlop={8}
        onPress={() => props.onRemove(attachment.id)}
        className="active:opacity-70 disabled:opacity-40"
      >
        <SymbolView name="xmark.circle.fill" size={14} tintColorClassName="accent-icon-subtle" />
      </Pressable>
    </View>
  );
}
