import { chatAttachmentKind } from "@t3tools/client-runtime/chat-attachment-kind";
import type { QueuedFollowUpAttachment } from "@t3tools/client-runtime/padcode-follow-up-queue";
import { Image } from "expo-image";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import type { FilePreviewSource } from "../../components/ui/FilePreviewModal";
import {
  queuedAttachmentImageSource,
  type QueuedAttachmentImageSource,
} from "../../state/followUpQueue";

const THUMBNAIL_LIMIT = 3;

export function useQueuedImageLoad(cacheKey: string | null) {
  const [failedKey, setFailedKey] = useState<string | null>(null);
  return {
    failed: cacheKey !== null && failedKey === cacheKey,
    onError: () => setFailedKey(cacheKey),
    retry: () => setFailedKey(null),
  };
}

export function QueuedAttachmentImage(props: {
  readonly source: QueuedAttachmentImageSource;
  readonly borderRadius: number;
  readonly failed: boolean;
  readonly onError: () => void;
}) {
  if (props.failed) {
    return (
      <View
        className="h-6 w-6 items-center justify-center bg-subtle"
        style={{ borderRadius: props.borderRadius }}
      >
        <SymbolView name="photo" size={12} tintColorClassName="accent-icon-subtle" />
      </View>
    );
  }
  return (
    <Image
      source={props.source}
      cachePolicy="memory-disk"
      contentFit="cover"
      style={{ width: 24, height: 24, borderRadius: props.borderRadius }}
      accessibilityIgnoresInvertColors
      onError={props.onError}
    />
  );
}

export function QueueAttachmentThumbnails(props: {
  readonly sessionId: string;
  readonly messageId: string;
  readonly updatedAt: string;
  readonly attachments: ReadonlyArray<QueuedFollowUpAttachment>;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}) {
  const images = props.attachments.flatMap((attachment, index) =>
    chatAttachmentKind(attachment.mediaType) === "image"
      ? [
          {
            source: queuedAttachmentImageSource(
              props.sessionId,
              props.messageId,
              index,
              props.updatedAt,
            ),
            name: attachment.name,
            mimeType: attachment.mediaType,
          },
        ]
      : [],
  );
  const previews = images.map(
    (image) =>
      ({
        kind: "image",
        uri: image.source.uri,
        name: image.name,
        mimeType: image.mimeType,
      }) as const,
  );
  const shown = images.slice(0, THUMBNAIL_LIMIT);
  const overflow = props.attachments.length - shown.length;
  if (props.attachments.length === 0) return null;
  return (
    <View className="shrink-0 flex-row items-center gap-1">
      {shown.map((image, index) => (
        <QueueAttachmentThumbnail
          key={image.source.uri}
          source={image.source}
          name={image.name}
          onPress={() => props.onPressPreview({ ...previews[index]!, gallery: previews })}
        />
      ))}
      {overflow > 0 ? (
        <View className="h-6 min-w-6 items-center justify-center rounded bg-subtle px-1">
          <Text className="text-2xs tabular-nums text-foreground-muted">
            {shown.length === 0 ? `${overflow}` : `+${overflow}`}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function QueueAttachmentThumbnail(props: {
  readonly source: QueuedAttachmentImageSource;
  readonly name: string;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const load = useQueuedImageLoad(props.source.cacheKey);
  return (
    // Its own press target, so tapping an image previews it instead of editing the message.
    <Pressable
      accessibilityRole={load.failed ? "button" : "imagebutton"}
      accessibilityLabel={load.failed ? gt`Retry` : gt`Open ${{ name: props.name }}`}
      hitSlop={6}
      onPress={load.failed ? load.retry : props.onPress}
      className="active:opacity-70"
    >
      <QueuedAttachmentImage
        source={props.source}
        borderRadius={4}
        failed={load.failed}
        onError={load.onError}
      />
    </Pressable>
  );
}
