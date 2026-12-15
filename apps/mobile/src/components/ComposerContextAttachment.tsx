import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { T, useGT } from "gt-react-native";
import { m } from "../i18n/messages";

import { Button } from "./ui/Button";
import { settlePromise, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { AsyncResult } from "effect/reactivity";
import * as Dialog from "./ui/Dialog";
import type { ComposerContextRecord, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Pressable, View } from "react-native";
import { Image } from "expo-image";
import { useEffect, useId, useRef, useState } from "react";
import type { DraftComposerAttachment } from "../lib/composerImages";
import { composerAttachmentInlineUri, isFileBackedComposerAttachment } from "../lib/composerImages";
import {
  loadLocalAttachmentPreview,
  useLocalAttachmentPreview,
} from "../lib/localAttachmentPreview";
import { shareAttachmentUrl } from "../lib/attachmentDownload";
import { assetImageSource } from "../lib/assetImageSource";
import {
  environmentRequestHeaders,
  useEnvironmentRequestHeaders,
} from "../lib/environmentRequestHeaders";
import { useAssetUrlOpener, useAssetUrlState } from "../state/assets";
import { AppText as Text } from "./ui/AppText";
import { FilePreviewModal } from "./ui/FilePreviewModal";
import { PresentationSource } from "./ui/NativePresentation";

export function ComposerContextAttachment(props: {
  record: Extract<ComposerContextRecord, { attachmentId: string }>;
  environmentId?: EnvironmentId;
  threadId?: ThreadId;
  attachment?: DraftComposerAttachment;
}) {
  const gt = useGT();
  const { record, attachment } = props;
  const shareSourceIdentifier = useId();
  const resource = {
    _tag: "attachment" as const,
    attachmentId: record.attachmentId,
    ...(props.threadId === undefined ? {} : { threadId: props.threadId }),
    fileName: record.name,
    mimeType: record.mimeType,
  };
  const local = attachment?.fileUri
    ? (attachment as DraftComposerAttachment & { fileUri: string })
    : undefined;
  const inlineUri = composerAttachmentInlineUri(attachment);
  const remoteEnvironmentId = local || inlineUri ? null : (props.environmentId ?? null);
  const asset = useAssetUrlState(remoteEnvironmentId, resource).state;
  const openUrl = useAssetUrlOpener(remoteEnvironmentId, resource);
  const localPreview = useLocalAttachmentPreview(local ?? null);
  const error = localPreview.error ? gt`The local file is unavailable. Attach it again.` : null;
  const [sharing, setSharing] = useState(false);
  const shareController = useRef<AbortController | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a share still preparing its file stops when the sheet closes
  useEffect(() => () => shareController.current?.abort(), []);
  const [previewOpen, setPreviewOpen] = useState(false);
  const uri = local
    ? localPreview.uri
    : (inlineUri ?? (asset._tag === "Success" ? asset.url : null));
  const headers = useEnvironmentRequestHeaders(remoteEnvironmentId, uri);
  const share = async () => {
    if (sharing) return;
    setSharing(true);
    const controller = new AbortController();
    shareController.current = controller;
    const result = await settlePromise(async () => {
      if (local) {
        const preview = await loadLocalAttachmentPreview(local, controller.signal);
        if (!preview) return;
        const shared = await settlePromise(() =>
          preview.share(controller.signal, shareSourceIdentifier),
        );
        preview.dispose();
        if (AsyncResult.isFailure(shared)) throw squashAtomCommandFailure(shared);
        return;
      }
      const url = await openUrl();
      if (!url || remoteEnvironmentId === null) throw new Error(gt`Reconnect and try again.`);
      await shareAttachmentUrl({
        url,
        headers: environmentRequestHeaders(remoteEnvironmentId, url),
        attachment: record,
        signal: controller.signal,
        sourceIdentifier: shareSourceIdentifier,
      });
    });
    if (shareController.current === controller) shareController.current = null;
    if (controller.signal.aborted) return;
    setSharing(false);
    if (AsyncResult.isFailure(result)) {
      const cause = squashAtomCommandFailure(result);
      Dialog.alert(
        gt`Could not open attachment`,
        cause instanceof Error ? (errorDisplayMessage(cause, m) ?? cause.message) : gt`Try again.`,
      );
    }
  };
  return (
    <View className="gap-3">
      {record.kind === "image" && uri ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Preview ${{ name: record.name }}`}
          onPress={() => setPreviewOpen(true)}
        >
          <Image
            source={
              remoteEnvironmentId === null
                ? { uri }
                : assetImageSource(remoteEnvironmentId, resource, uri, { headers })
            }
            style={{ width: "100%", height: 280 }}
            contentFit="contain"
            accessibilityLabel={record.name}
          />
        </Pressable>
      ) : null}
      {error || (!local && asset._tag === "Failure") ? (
        <Text className="text-foreground-muted">
          {error ?? <T>Attachment unavailable. Reconnect and try again.</T>}
        </Text>
      ) : null}
      <PresentationSource identifier={shareSourceIdentifier}>
        <Button
          label={sharing ? gt`Opening attachment…` : gt`Open or share attachment`}
          tone="secondary"
          disabled={sharing}
          onPress={() => void share()}
          fullWidth
          loading={sharing}
        />
      </PresentationSource>
      {previewOpen && record.kind === "image" && uri ? (
        <FilePreviewModal
          source={{
            kind: "image",
            name: record.name,
            ...(remoteEnvironmentId === null
              ? { uri }
              : { environmentId: remoteEnvironmentId, resource }),
            actionsSource: {
              name: record.name,
              mimeType: record.mimeType,
              ...(attachment && isFileBackedComposerAttachment(attachment)
                ? { attachment }
                : inlineUri === undefined && props.environmentId
                  ? { environmentId: props.environmentId, resource }
                  : { uri }),
            },
          }}
          onRequestClose={() => setPreviewOpen(false)}
        />
      ) : null}
    </View>
  );
}
