import { useAtomValue } from "@effect/atom-react";
import {
  AuthOrchestrationOperateScope,
  type ChatAttachment,
  type GuestMessageId,
  type ScopedThreadRef,
  type ThreadGuestShare,
} from "@t3tools/contracts";
import type { Share } from "@t3tools/padcode-api/contract/shares";
import { AsyncResult } from "effect/reactivity";
import { msg, T, useGT, plural, part, useMessages } from "gt-react";
import { CheckIcon, CopyIcon, UserIcon } from "lucide-react";
import { useState } from "react";

import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useNowMinute } from "~/hooks/useNowMinute";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useQuietThreadProjection } from "~/state/entities";
import { createShare, isPadcodeApiError, revokeShare } from "~/padcodeApi";
import { refreshSessionShares, sessionSharesAtom } from "~/state/guestShares";
import { useEnvironmentScope } from "~/state/session";
import { threadEnvironment } from "~/state/threads";
import { cn } from "~/lib/utils";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { formatGuestExpiry } from "../guest/guestStream.logic";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { toastManager } from "../ui/toast";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { useAssetUrls } from "~/assets/assetUrls";
import { type ChatFileAttachment, isImageAttachment } from "../../types";
import { buildExpandedImagePreview, type ExpandedImagePreview } from "./ExpandedImagePreview";
import { GuestMessageAttachments } from "./GuestMessageAttachments";
import { GuestMessageName, guestBubbleClassName } from "./guestMessageStyle";
import { canShareWithGuestAtom } from "./guestShareAvailability";
import { guestShareDialogThreadAtom } from "./guestShareDialogState";

const NO_SHARES: ReadonlyArray<Share> = [];

function useThreadGuestShare(threadRef: ScopedThreadRef | null): ThreadGuestShare | null {
  return useQuietThreadProjection(threadRef)?.projection.thread.guestShare ?? null;
}

export function GuestShareDialogHost() {
  const threadRef = useAtomValue(guestShareDialogThreadAtom);
  if (threadRef === null) return null;
  return (
    <GuestShareDialog
      key={`${threadRef.environmentId}:${threadRef.threadId}`}
      threadRef={threadRef}
      onClose={() => appAtomRegistry.set(guestShareDialogThreadAtom, null)}
    />
  );
}

function useSessionShares(sessionId: string): ReadonlyArray<Share> {
  const result = useAtomValue(sessionSharesAtom(sessionId));
  return AsyncResult.isSuccess(result) ? result.value : NO_SHARES;
}

function useLiveShares(shares: ReadonlyArray<Share>): ReadonlyArray<Share> {
  const nowMinute = useNowMinute();
  const now = Date.parse(`${nowMinute}Z`);
  return shares.filter((share) => Date.parse(share.expiresAt) > now);
}

type CreateState =
  | { readonly status: "idle" }
  | { readonly status: "creating" }
  | { readonly status: "created"; readonly url: string }
  | { readonly status: "failed"; readonly message: string };

function GuestShareDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const allShares = useLiveShares(useSessionShares(threadRef.threadId));
  const canCreate = useAtomValue(canShareWithGuestAtom(threadRef.environmentId));
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "guest link",
      unavailableMessage: msg("Clipboard API is unavailable while copying guest link."),
      failureMessage: msg("Failed to copy guest link to the clipboard."),
    },
  });
  const [state, setState] = useState<CreateState>({ status: "idle" });
  const [allowSend, setAllowSend] = useState(false);
  const [revoking, setRevoking] = useState<ReadonlySet<string>>(new Set());

  const create = async () => {
    setState({ status: "creating" });
    try {
      const share = await createShare({ sessionId: threadRef.threadId, allowSend });
      refreshSessionShares(threadRef.threadId);
      setState({ status: "created", url: share.url });
    } catch (error) {
      setState({
        status: "failed",
        message: isPadcodeApiError(error) ? error.message : gt`Could not create a guest link.`,
      });
    }
  };

  const shares = allShares.filter((share) => state.status !== "created" || share.url !== state.url);

  const revoke = async (shareId: string) => {
    setRevoking((ids) => new Set(ids).add(shareId));
    await revokeShare(shareId).catch((error: unknown) =>
      setState({
        status: "failed",
        message: isPadcodeApiError(error) ? error.message : gt`Could not stop sharing.`,
      }),
    );
    refreshSessionShares(threadRef.threadId);
    setRevoking((ids) => {
      const next = new Set(ids);
      next.delete(shareId);
      return next;
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && state.status !== "creating") onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <T>Share with guest</T>
          </DialogTitle>
          <DialogDescription>
            <T>
              The guest sees the thread as you do, including command output and the agent&apos;s
              reasoning, without signing in. Files, terminal and git stay with you.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="flex flex-col gap-3">
            {state.status === "created" ? (
              <div className="flex items-center gap-2">
                <Input
                  readOnly
                  aria-label={gt`Guest link`}
                  value={state.url}
                  onFocus={(event) => event.currentTarget.select()}
                />
                <Button size="sm" variant="outline" onClick={() => copyToClipboard(state.url)}>
                  {isCopied ? <CheckIcon /> : <CopyIcon />}
                  {isCopied ? gt`Copied` : gt({ context: "verb, copy the link" })`Copy`}
                </Button>
              </div>
            ) : (
              <>
                <label className="flex cursor-pointer items-start gap-3">
                  <Checkbox
                    className="mt-0.5"
                    checked={allowSend}
                    disabled={state.status === "creating"}
                    onCheckedChange={(checked) => setAllowSend(checked === true)}
                  />
                  <span className="min-w-0 text-sm">
                    <T>Let the guest send messages</T>
                  </span>
                </label>
                <p className="text-muted-foreground text-sm">
                  <T>
                    The link expires in 24 hours. Stopping a link ends new visits at once; a guest
                    already watching can keep reading for up to two minutes.
                  </T>
                </p>
              </>
            )}
            {state.status === "failed" ? (
              <p role="alert" className="text-destructive text-xs">
                {state.message}
              </p>
            ) : null}
            {shares.length > 0 ? (
              <ul className="flex flex-col gap-1.5" aria-label={gt`Active guest links`}>
                {shares.map((share) => (
                  <li
                    key={share.id}
                    className="flex items-center gap-2 text-muted-foreground text-xs"
                  >
                    <UserIcon aria-hidden className="size-3.5 shrink-0" />
                    <span className="min-w-0 flex-1 truncate">
                      {share.allowSend ? gt`Can send messages` : gt`Read only`}
                      {" · "}
                      <GuestShareExpiry expiresAt={share.expiresAt} />
                    </span>
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      onClick={() => copyToClipboard(share.url)}
                    >
                      <CopyIcon />
                      {gt({ context: "verb, copy the link" })`Copy`}
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost-muted"
                      disabled={revoking.has(share.id)}
                      onClick={() => void revoke(share.id)}
                    >
                      <T>Stop sharing</T>
                    </Button>
                  </li>
                ))}
              </ul>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          {state.status === "created" ? (
            <Button size="sm" onClick={onClose}>
              <T context="button that closes the dialog">Done</T>
            </Button>
          ) : (
            <>
              <Button
                variant="outline"
                size="sm"
                onClick={onClose}
                disabled={state.status === "creating"}
              >
                <T>Cancel</T>
              </Button>
              <Button
                size="sm"
                onClick={() => void create()}
                disabled={!canCreate || state.status === "creating"}
              >
                {state.status === "creating" ? gt`Creating...` : gt`Create link`}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function GuestShareExpiry({ expiresAt }: { readonly expiresAt: string }) {
  const m = useMessages();
  const nowMinute = useNowMinute();
  return <>{formatGuestExpiry(expiresAt, Date.parse(`${nowMinute}Z`), m)}</>;
}

/** Header status for a shared thread, with the way to end the share. */
export function GuestShareIndicator({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const shares = useSessionShares(threadRef.threadId);
  const liveShares = useLiveShares(shares);
  const [closing, setClosing] = useState(false);
  const share = liveShares[0] ?? shares[0];
  if (share === undefined) return null;
  return (
    <div className="flex shrink-0 items-center gap-1 text-muted-foreground text-xs">
      <UserIcon aria-hidden className="size-3.5" />
      <GuestShareStatus share={{ expiresAt: share.expiresAt, guestName: null }} />
      <Button
        size="xs"
        variant="ghost-muted"
        disabled={closing}
        onClick={async () => {
          setClosing(true);
          const results = await Promise.allSettled(shares.map((each) => revokeShare(each.id)));
          refreshSessionShares(threadRef.threadId);
          setClosing(false);
          if (results.some((result) => result.status === "rejected")) {
            toastManager.add({ type: "error", title: gt`Could not stop sharing.` });
          }
        }}
      >
        <T>Stop sharing</T>
      </Button>
    </div>
  );
}

function GuestShareStatus({
  share,
}: {
  readonly share: { readonly expiresAt: string; readonly guestName: string | null };
}) {
  const gt = useGT();
  const expired = useDeadlinePassed(Date.parse(share.expiresAt));
  // The share stays on the thread after it expires, until the owner clears it.
  if (expired) {
    return (
      <span>
        <T>Guest link expired</T>
      </span>
    );
  }
  return (
    <span>
      {share.guestName !== null
        ? gt`${{ guestName: share.guestName }} is a guest`
        : gt`Guest link active`}
    </span>
  );
}

/**
 * A guest's messages wait at the end of the timeline until the owner sends or dismisses each one.
 * Sent ones then show in the timeline as normal user messages with the guest's name.
 */
export function GuestPendingMessages({
  threadRef,
  onImageExpand,
  onFileOpen,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onImageExpand: (preview: ExpandedImagePreview) => void;
  readonly onFileOpen: (attachment: ChatFileAttachment) => void;
}) {
  const gt = useGT();
  const share = useThreadGuestShare(threadRef);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthOrchestrationOperateScope);
  const resolveGuestMessage = useOrchestrationCommand(threadEnvironment.resolveGuestMessage, {
    label: "resolve guest message",
  });
  const [busyIds, setBusyIds] = useState<ReadonlySet<GuestMessageId>>(new Set());
  const pending = share?.messages.filter((message) => message.status === "pending") ?? [];
  // The files are the thread's attachments, which the owner's environment serves like any other.
  const images = pending.flatMap((message) => message.attachments ?? []).filter(isImageAttachment);
  const imageUrls = useAssetUrls(
    threadRef.environmentId,
    images.map((image) => ({ _tag: "attachment" as const, attachmentId: image.id })),
  );
  const imageUrlById = new Map(
    images.flatMap((image, index) => {
      const url = imageUrls[index];
      return url ? [[image.id, url] as const] : [];
    }),
  );
  if (share === null || pending.length === 0) return null;
  const guestName = share.guestName ?? gt`Guest`;
  const openImage = (attachment: ChatAttachment) => {
    const preview = buildExpandedImagePreview(
      images.map((image) => ({ ...image, previewUrl: imageUrlById.get(image.id) ?? "" })),
      attachment.id,
    );
    if (preview) onImageExpand(preview);
  };

  const resolve = async (guestMessageId: GuestMessageId, decision: "send" | "dismiss") => {
    setBusyIds((ids) => new Set(ids).add(guestMessageId));
    await resolveGuestMessage({
      environmentId: threadRef.environmentId,
      input: { threadId: threadRef.threadId, guestMessageId, decision },
    });
    setBusyIds((ids) => {
      const next = new Set(ids);
      next.delete(guestMessageId);
      return next;
    });
  };

  return (
    <ol
      className="chat-content-lane flex flex-col gap-4 pb-4"
      aria-label={gt`${plural(
        { count: pending.length },
        {
          one: part`${{ count: pending.length }} guest message waiting`,
          other: part`${{ count: pending.length }} guest messages waiting`,
        },
      )}`}
      aria-live="polite"
    >
      {pending.map((message) => {
        const busy = busyIds.has(message.id);
        return (
          <li key={message.id} className="flex flex-col items-end gap-1">
            <GuestMessageName name={guestName} />
            <div
              className={cn(
                "flex min-w-0 max-w-[80%] flex-col gap-2 rounded-2xl p-3 text-foreground",
                guestBubbleClassName(true),
              )}
            >
              <GuestMessageAttachments
                attachments={message.attachments ?? []}
                imageUrl={(attachment) => imageUrlById.get(attachment.id)}
                onOpenImage={openImage}
                onOpenFile={onFileOpen}
              />
              {message.text ? (
                <p className="text-sm leading-relaxed whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {message.text}
                </p>
              ) : null}
            </div>
            {canOperate ? (
              <div className="flex items-center gap-1 pe-1">
                <Button
                  size="xs"
                  variant="ghost-muted"
                  disabled={busy}
                  aria-label={gt`Dismiss message from ${{ guestName }}`}
                  onClick={() => void resolve(message.id, "dismiss")}
                >
                  <T>Dismiss</T>
                </Button>
                <Button
                  size="xs"
                  disabled={busy}
                  aria-label={gt`Send message from ${{ guestName }}`}
                  onClick={() => void resolve(message.id, "send")}
                >
                  <T>Send</T>
                </Button>
              </div>
            ) : null}
          </li>
        );
      })}
    </ol>
  );
}
