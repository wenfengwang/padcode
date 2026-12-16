import type { ChatAttachment, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Image, type ImageSource } from "expo-image";
import { useGT } from "gt-react-native";
import { type ReactNode, useState } from "react";
import { Pressable, View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { SymbolView } from "../../components/ui/AppSymbol";
import type { FilePreviewSource } from "../../components/ui/FilePreviewModal";
import { assetImageSource } from "../../lib/assetImageSource";
import { useEnvironmentRequestHeaders } from "../../lib/environmentRequestHeaders";
import { remoteAttachmentImageSource } from "../../lib/filePreviewGallery";
import { useAssetUrlState } from "../../state/assets";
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

function FailedQueuedImage(props: { readonly borderRadius: number }) {
  return (
    <View
      className="h-6 w-6 items-center justify-center bg-subtle"
      style={{ borderRadius: props.borderRadius }}
    >
      <SymbolView name="photo" size={12} tintColorClassName="accent-icon-subtle" />
    </View>
  );
}

export function QueuedAttachmentImage(props: {
  readonly source: ImageSource;
  readonly borderRadius: number;
  readonly failed: boolean;
  readonly onError: () => void;
}) {
  if (props.failed) return <FailedQueuedImage borderRadius={props.borderRadius} />;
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
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}) {
  const images = props.attachments.flatMap((attachment, index) =>
    attachment.type === "image"
      ? [
          {
            source: queuedAttachmentImageSource(
              props.sessionId,
              props.messageId,
              index,
              props.updatedAt,
            ),
            name: attachment.name,
            mimeType: attachment.mimeType,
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
  if (props.attachments.length === 0) return null;
  return (
    <ThumbnailStrip shown={shown.length} total={props.attachments.length}>
      {shown.map((image, index) => (
        <QueueAttachmentThumbnail
          key={image.source.uri}
          source={image.source}
          name={image.name}
          onPress={() => props.onPressPreview({ ...previews[index]!, gallery: previews })}
        />
      ))}
    </ThumbnailStrip>
  );
}

/** The images of an input Paddock holds in its queue, read as its sent copy reads them. */
export function PaddockQueueAttachmentThumbnails(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly attachments: ReadonlyArray<ChatAttachment>;
  readonly onPressPreview: (source: FilePreviewSource) => void;
}) {
  const previews = props.attachments.flatMap((attachment) =>
    attachment.type === "image"
      ? [
          remoteAttachmentImageSource(
            props.environmentId,
            attachment.id,
            attachment,
            props.threadId,
          ),
        ]
      : [],
  );
  const shown = previews.slice(0, THUMBNAIL_LIMIT);
  if (props.attachments.length === 0) return null;
  return (
    <ThumbnailStrip shown={shown.length} total={props.attachments.length}>
      {shown.map((preview) => (
        <PaddockQueueAttachmentThumbnail
          key={preview.resource.attachmentId}
          environmentId={props.environmentId}
          preview={preview}
          onPress={() => props.onPressPreview({ ...preview, gallery: previews })}
        />
      ))}
    </ThumbnailStrip>
  );
}

function ThumbnailStrip(props: {
  readonly shown: number;
  readonly total: number;
  readonly children: ReactNode;
}) {
  const overflow = props.total - props.shown;
  return (
    <View className="shrink-0 flex-row items-center gap-1">
      {props.children}
      {overflow > 0 ? (
        <View className="h-6 min-w-6 items-center justify-center rounded bg-subtle px-1">
          <Text className="text-2xs tabular-nums text-foreground-muted">
            {props.shown === 0 ? `${overflow}` : `+${overflow}`}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function PaddockQueueAttachmentThumbnail(props: {
  readonly environmentId: EnvironmentId;
  readonly preview: ReturnType<typeof remoteAttachmentImageSource>;
  readonly onPress: () => void;
}) {
  const gt = useGT();
  const { resource, name } = props.preview;
  const asset = useAssetUrlState(props.environmentId, resource);
  const uri = asset.state._tag === "Success" ? asset.state.url : null;
  const headers = useEnvironmentRequestHeaders(props.environmentId, uri);
  const load = useQueuedImageLoad(uri);
  const failed =
    load.failed ||
    asset.state._tag === "Failure" ||
    (asset.state._tag === "Loading" && asset.state.asleep === true);
  return (
    <Pressable
      accessibilityRole={failed ? "button" : "imagebutton"}
      accessibilityLabel={failed ? gt`Retry` : gt`Open ${{ name }}`}
      hitSlop={6}
      onPress={
        failed
          ? () => {
              load.retry();
              asset.retry();
            }
          : props.onPress
      }
      className="active:opacity-70"
    >
      {failed ? (
        <FailedQueuedImage borderRadius={4} />
      ) : uri === null ? (
        <View className="h-6 w-6 rounded bg-subtle" />
      ) : (
        <QueuedAttachmentImage
          source={assetImageSource(props.environmentId, resource, uri, { headers })}
          borderRadius={4}
          failed={false}
          onError={load.onError}
        />
      )}
    </Pressable>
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
