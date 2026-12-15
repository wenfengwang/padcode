import { type ClientToken, PaddockClient, type TokenScope } from "@paddockai/client";
import { PaddockProvider, usePaddock } from "@paddockai/react";
import {
  EnvironmentId,
  GUEST_MESSAGE_MAX_LENGTH,
  ThreadId,
  type GuestThreadModel,
  type ThreadGuestMessage,
  type ThreadGuestMessageStatus,
} from "@t3tools/contracts";
import { GUEST_NAME_MAX_LENGTH, type GuestShare } from "@t3tools/padcode-api/contract/shares";
import { uniqueAttachmentNames } from "@t3tools/client-runtime/attachment-names";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { ArrowUpIcon, PaperclipIcon, XIcon } from "lucide-react";
import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
} from "react";
import { msg, T, useGT, useMessages, type Msg } from "gt-react";

import { m } from "~/i18n/messages";
import { useDeadlinePassed } from "~/hooks/useDeadline";
import { useNowMinute } from "~/hooks/useNowMinute";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useTheme } from "~/hooks/useTheme";
import { cn } from "~/lib/utils";
import { fetchGuestToken, isPadcodeApiError, type GuestToken } from "~/padcodeApi";
import { PaddockThreadScope, usePaddockThread } from "~/state/paddockThread";
import { ComposerControl, ComposerControlIcon } from "../chat/ComposerControl";
import type { ExpandedImagePreview } from "../chat/ExpandedImagePreview";
import { GuestMessageAttachments } from "../chat/GuestMessageAttachments";
import { PierreEntryIcon } from "../chat/PierreEntryIcon";
import { GuestMessageName, guestBubbleClassName } from "../chat/guestMessageStyle";
import { READ_ONLY_ENVIRONMENT_ID, ReadOnlyThreadTimeline } from "../chat/ReadOnlyThreadTimeline";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { getDisplayModelName, getTriggerDisplayModelName } from "../chat/providerIconUtils";
import type { TimelineRow } from "../chat/timelineRowContext";
import { GuestHtmlRender } from "./GuestHtmlRender";
import { downloadMedia } from "../media/mediaContent";
import { mediaFileName } from "../media/MediaActions";
import { saveUrl } from "~/lib/saveFile";
import { toastManager } from "../ui/toast";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { formatGuestExpiry, guestAttachmentUrl, guestFilesProblem } from "./guestStream.logic";
import {
  createGuestResourceUrls,
  PaddockResourcesContext,
  usePaddockResourceOpener,
} from "~/state/paddockResourceUrls";
import type { PaddockResourceUrls } from "@t3tools/client-runtime/state/paddock-resource-urls";
import type { ChatFileAttachment } from "~/types";

function readShareId(): string | null {
  try {
    const shareId = decodeURIComponent(window.location.hash.slice(1)).trim();
    return shareId === "" ? null : shareId;
  } catch {
    return null;
  }
}

interface Guest {
  readonly guestId: string;
  readonly name: string | null;
}

const guestKey = (shareId: string) => `padcode:guest:${shareId}`;

function newGuestId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

function readGuest(shareId: string): Guest {
  try {
    const stored = JSON.parse(sessionStorage.getItem(guestKey(shareId)) ?? "null") as Guest | null;
    if (typeof stored?.guestId === "string" && /^[A-Za-z0-9_-]{16,64}$/.test(stored.guestId)) {
      return {
        guestId: stored.guestId,
        name: typeof stored.name === "string" ? stored.name : null,
      };
    }
  } catch {}
  return { guestId: newGuestId(), name: null };
}

function writeGuest(shareId: string, guest: Guest) {
  try {
    sessionStorage.setItem(guestKey(shareId), JSON.stringify(guest));
  } catch {}
}

const STATUS_LABEL: Record<ThreadGuestMessageStatus, string | Msg> = {
  pending: msg("Waiting for approval"),
  sent: msg({ context: "message status" })`Sent`,
  dismissed: msg("Not sent"),
};

const NO_UNPLACED_MESSAGES: ReadonlyArray<ThreadGuestMessage> = [];
const NO_T3_SHARE = "";

/** Same column as the owner's timeline, so both views wrap text at the same width. */
const LANE = "chat-content-lane px-4";

interface Joined {
  readonly guestId: string;
  readonly name: string;
  readonly first: GuestToken | null;
}

export function GuestPage() {
  const [shareId] = useState(readShareId);
  const [guest] = useState(() => (shareId === null ? null : readGuest(shareId)));
  const [joined, setJoined] = useState<Joined | null>(() =>
    guest?.name == null ? null : { guestId: guest.guestId, name: guest.name, first: null },
  );
  // Pasting another guest link into this tab changes only the hash, which does not reload the
  // page; reload so the new link is read instead of the one already open.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hashchange listener reloads the page when another guest link is pasted into this tab
  useEffect(() => {
    const onHashChange = () => window.location.reload();
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  return (
    <div className="flex h-dvh flex-col bg-background text-foreground">
      {shareId === null || guest === null ? (
        <EndedNotice />
      ) : joined === null ? (
        <NameForm
          shareId={shareId}
          guestId={guest.guestId}
          onJoined={(name, first) => {
            writeGuest(shareId, { guestId: guest.guestId, name });
            setJoined({ guestId: guest.guestId, name, first });
          }}
        />
      ) : (
        <GuestSession key={shareId} shareId={shareId} joined={joined} />
      )}
    </div>
  );
}

function EndedNotice() {
  const gt = useGT();
  return (
    <Notice
      title={gt`This link has ended or is not valid`}
      detail={gt`Ask the owner for a new link.`}
    />
  );
}

type Session =
  | { readonly status: "connecting" }
  | { readonly status: "ended" }
  | { readonly status: "failed"; readonly message: string }
  | {
      readonly status: "open";
      readonly share: GuestShare;
      readonly paddock: PaddockClient;
      readonly resources: PaddockResourceUrls;
    };

function GuestSession({ shareId, joined }: { readonly shareId: string; readonly joined: Joined }) {
  const gt = useGT();
  const [session, setSession] = useState<Session>({ status: "connecting" });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- gets the first guest token, then builds the guest's Paddock client from the share it names
  useEffect(() => {
    let live = true;
    let unused: ClientToken | null = null;
    let sessionId: string | null = null;
    const end = (error: unknown) => {
      if (!live) return;
      if (isPadcodeApiError(error) && error.status === 404) setSession({ status: "ended" });
    };
    const mint = async (scope: TokenScope): Promise<ClientToken> => {
      if (!("sessionId" in scope) || scope.sessionId !== sessionId) {
        throw new Error("A guest token only covers the shared session.");
      }
      if (unused !== null) {
        const token = unused;
        unused = null;
        return token;
      }
      try {
        return (await fetchGuestToken(shareId, joined)).token;
      } catch (error) {
        end(error);
        throw error;
      }
    };
    void (joined.first === null ? fetchGuestToken(shareId, joined) : Promise.resolve(joined.first))
      .then((first) => {
        if (!live) return;
        unused = first.token;
        sessionId = first.share.sessionId;
        const paddock = new PaddockClient({ baseUrl: first.share.paddockBaseUrl, token: mint });
        setSession({
          status: "open",
          share: first.share,
          paddock,
          resources: createGuestResourceUrls(paddock),
        });
      })
      .catch((error: unknown) => {
        if (!live) return;
        if (isPadcodeApiError(error) && error.status === 404) setSession({ status: "ended" });
        else
          setSession({
            status: "failed",
            message: isPadcodeApiError(error)
              ? error.message
              : m(msg("Could not reach the server.")),
          });
      });
    return () => {
      live = false;
    };
  }, [joined, shareId]);

  if (session.status === "connecting") return <Notice title={gt`Connecting...`} />;
  if (session.status === "ended") return <EndedNotice />;
  if (session.status === "failed") return <Notice title={session.message} />;
  return (
    <PaddockProvider client={session.paddock}>
      <PaddockResourcesContext value={session.resources}>
        <PaddockThreadScope
          environmentId={EnvironmentId.make(session.share.agentId)}
          threadId={session.share.sessionId}
          missing={<EndedNotice />}
        >
          <GuestThread share={session.share} />
        </PaddockThreadScope>
      </PaddockResourcesContext>
    </PaddockProvider>
  );
}

function Notice({ title, detail }: { readonly title: string; readonly detail?: string }) {
  return (
    <div className="m-auto flex max-w-sm flex-col gap-1 p-6 text-center">
      <p className="text-sm font-medium">{title}</p>
      {detail ? <p className="text-xs text-muted-foreground">{detail}</p> : null}
    </div>
  );
}

function NameForm({
  shareId,
  guestId,
  onJoined,
}: {
  readonly shareId: string;
  readonly guestId: string;
  readonly onJoined: (name: string, first: GuestToken) => void;
}) {
  const gt = useGT();
  const [name, setName] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const trimmed = name.trim();
    if (trimmed === "" || submitting) return;
    setSubmitting(true);
    try {
      onJoined(trimmed, await fetchGuestToken(shareId, { name: trimmed, guestId }));
    } catch (failure) {
      setSubmitting(false);
      setError(
        isPadcodeApiError(failure) && failure.status === 404
          ? gt`This link has ended or is not valid`
          : isPadcodeApiError(failure)
            ? failure.message
            : gt`Could not reach the server.`,
      );
    }
  };
  return (
    <form className="m-auto flex w-full max-w-xs flex-col gap-3 p-6" onSubmit={submit}>
      <h1 className="text-base font-medium">
        <T>Join a shared thread</T>
      </h1>
      <label className="flex flex-col gap-1.5 text-sm" htmlFor="guest-name">
        {gt`Your name`}
        <Input
          id="guest-name"
          autoFocus
          autoComplete="name"
          maxLength={GUEST_NAME_MAX_LENGTH}
          value={name}
          onChange={(event) => setName(event.target.value)}
        />
      </label>
      {error !== null ? (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      ) : null}
      <Button type="submit" disabled={submitting || name.trim() === ""}>
        <T context="verb, join a shared thread">Join</T>
      </Button>
      <p className="text-xs text-muted-foreground">
        <T>The owner and the agent see your name next to anything you send.</T>
      </p>
    </form>
  );
}

/** The owner's timeline, read-only, with the guest's own messages and composer below it. */
function GuestThread({ share }: { readonly share: GuestShare }) {
  const gt = useGT();
  const thread = usePaddockThread();
  const title = thread?.shell.title ?? gt`Shared thread`;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- sets document.title to the shared thread's title
  useEffect(() => {
    document.title = title;
  }, [title]);
  const threadId = ThreadId.make(share.sessionId);
  const opener = usePaddockResourceOpener();
  const resolve = useMessages();
  const openFile = useStableCallback((file: ChatFileAttachment) => {
    opener
      .open(READ_ONLY_ENVIRONMENT_ID, {
        _tag: "attachment",
        attachmentId: file.id,
        threadId,
        fileName: file.name,
        mimeType: file.mimeType,
      })
      .then((url) => (url === null ? undefined : saveUrl(url, file.name)))
      .then(
        () => undefined,
        (error: unknown) =>
          toastManager.add({
            type: "error",
            title: gt`Could not download ${{ name: file.name }}`,
            description: thrownErrorMessage(error, resolve) ?? gt`The attachment is unavailable.`,
          }),
      );
  });
  const expandImage = useGuestImageExpand();
  const renderHtmlRender = useStableCallback(
    (row: Extract<TimelineRow, { kind: "html-render" }>) => (
      <GuestHtmlRender itemId={row.id} reference={row.htmlRender} shareId={NO_T3_SHARE} />
    ),
  );
  const model: GuestThreadModel | null =
    thread === null
      ? null
      : { driver: null, name: thread.session.config.model ?? thread.session.harness };
  return (
    <>
      <header className="flex shrink-0 items-center gap-3 border-b border-border px-4 py-2.5">
        <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{title}</h1>
        <ExpiryLabel expiresAt={share.expiresAt} />
      </header>
      <ReadOnlyThreadTimeline
        // No ":" so the timeline finds no environment thread behind the key.
        threadKey={`guest-${share.sessionId}`}
        attachmentThreadId={threadId}
        onImageExpand={expandImage}
        onFileOpen={openFile}
        renderHtmlRender={renderHtmlRender}
        renderFooter={() =>
          NO_UNPLACED_MESSAGES.length === 0 ? null : (
            <ol className="chat-content-lane flex flex-col gap-4 pb-4">
              {NO_UNPLACED_MESSAGES.map((message) => (
                <li key={message.id}>
                  <UnplacedGuestMessage shareId={NO_T3_SHARE} message={message} />
                </li>
              ))}
            </ol>
          )
        }
      >
        {({ scrollToEnd }) => (
          <div className={cn(LANE, "shrink-0 pb-4")}>
            <GuestComposer
              sessionId={share.sessionId}
              allowSend={share.allowSend}
              model={model}
              onSent={scrollToEnd}
            />
          </div>
        )}
      </ReadOnlyThreadTimeline>
    </>
  );
}

function ExpiryLabel({ expiresAt }: { readonly expiresAt: string }) {
  const expired = useDeadlinePassed(Date.parse(expiresAt));
  const nowMinute = useNowMinute();
  const m = useMessages();
  return (
    <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
      {expired ? m(msg("Expired")) : formatGuestExpiry(expiresAt, Date.parse(`${nowMinute}Z`), m)}
    </span>
  );
}

const BUBBLE =
  "flex min-w-0 max-w-[80%] flex-col gap-2 rounded-2xl p-3 text-sm whitespace-pre-wrap [overflow-wrap:anywhere]";

const openInNewTab = (url: string) => window.open(url, "_blank", "noopener,noreferrer");

/** Opens a guest's expanded image: a web image in a new tab, and one the page holds as a saved file. */
export function useGuestImageExpand() {
  const gt = useGT();
  const resolve = useMessages();
  return useStableCallback((preview: ExpandedImagePreview) => {
    const image = preview.images[preview.index];
    if (!image || image.src === null) return;
    if (/^https?:/i.test(image.src)) {
      openInNewTab(image.src);
      return;
    }
    downloadMedia(image.src, mediaFileName(image.actionsSource ?? image)).catch((error: unknown) =>
      toastManager.add({
        type: "error",
        title: gt`Could not download ${{ name: image.name }}`,
        description: thrownErrorMessage(error, resolve) ?? gt`The attachment is unavailable.`,
      }),
    );
  });
}

/** A guest message the owner has not sent yet, or chose not to send. */
function UnplacedGuestMessage({
  shareId,
  message,
}: {
  readonly shareId: string;
  readonly message: ThreadGuestMessage;
}) {
  // A dismissed message's files are deleted, so only their names remain.
  const served = message.status !== "dismissed";
  const gt = useGT();
  const m = useMessages();
  const url = (attachment: { readonly id: string }) => guestAttachmentUrl(shareId, attachment.id);
  return (
    <div className="flex flex-col items-end gap-1">
      <GuestMessageName name={gt({ context: "the guest's own messages" })`You`} />
      <div
        className={cn(
          BUBBLE,
          guestBubbleClassName(message.status !== "sent"),
          message.status === "dismissed" ? "text-muted-foreground" : "text-message-foreground",
        )}
      >
        <GuestMessageAttachments
          attachments={message.attachments ?? []}
          imageUrl={(attachment) => (served ? url(attachment) : undefined)}
          onOpenImage={(attachment) => openInNewTab(url(attachment))}
          {...(served ? { fileHref: url } : {})}
        />
        {message.text ? <span>{message.text}</span> : null}
      </div>
      <p className="me-1 text-2xs text-muted-foreground">{m(STATUS_LABEL[message.status])}</p>
    </div>
  );
}

/** The thread's model, labeled as the owner's composer labels it, with no way to change it. */
function GuestModelLabel({ model }: { readonly model: GuestThreadModel }) {
  const label = getTriggerDisplayModelName({ slug: model.name, ...model }, model.driver);
  const fullLabel = getDisplayModelName({ slug: model.name, ...model });
  const gt = useGT();
  return (
    <ComposerControl
      render={<span />}
      aria-label={gt`Model: ${{ model: fullLabel }}`}
      className="pointer-events-none min-w-0 shrink"
    >
      {model.driver === null ? null : (
        <ProviderInstanceIcon
          driverKind={model.driver}
          displayName={label}
          className="size-4"
          iconClassName="size-4"
        />
      )}
      <span className="min-w-0 truncate" data-chat-provider-model-picker-label="true">
        {label}
      </span>
    </ComposerControl>
  );
}

interface StagedFile {
  readonly key: string;
  readonly file: File;
}

/** A staged image's thumbnail; its object URL lives as long as the element. */
function StagedImage({ file }: { readonly file: File }) {
  return (
    <img
      alt={file.name}
      className="size-full object-cover"
      ref={(image) => {
        if (!image) return;
        const url = URL.createObjectURL(file);
        image.src = url;
        return () => URL.revokeObjectURL(url);
      }}
    />
  );
}

function GuestComposer({
  sessionId,
  allowSend,
  model,
  onSent,
}: {
  readonly sessionId: string;
  readonly allowSend: boolean;
  readonly model: GuestThreadModel | null;
  /** The guest's own message comes into view even if they had scrolled up, as the owner's does. */
  readonly onSent: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const locale = useFormattingLocale();
  const [text, setText] = useState("");
  const [files, setFiles] = useState<ReadonlyArray<StagedFile>>([]);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const nextFileKey = useRef(0);
  const { resolvedTheme } = useTheme();
  const addFiles = (added: ReadonlyArray<File>) => {
    if (added.length === 0) return;
    const next = [
      ...files,
      ...added.map((file) => ({ key: `staged-${nextFileKey.current++}`, file })),
    ];
    const problem = guestFilesProblem(
      next.map((staged) => staged.file),
      m,
    );
    setError(problem);
    if (problem === null) setFiles(next);
  };
  const paddock = usePaddock();
  const send = async () => {
    const trimmed = text.trim();
    if (!allowSend || (trimmed === "" && files.length === 0) || sending) return;
    setSending(true);
    const sentFiles = files;
    let failure: string | null = null;
    try {
      const names = uniqueAttachmentNames(sentFiles.map((staged) => staged.file.name));
      await paddock.session(sessionId).send({
        text: trimmed,
        attachments: sentFiles.map((staged, index) => ({ name: names[index]!, data: staged.file })),
      });
    } catch (error) {
      failure = error instanceof Error ? error.message : gt`Could not send the message.`;
    }
    setSending(false);
    setError(failure);
    // Keep anything typed or attached while the request was in flight.
    if (failure === null) {
      onSent();
      setText((current) => (current.trim() === trimmed ? "" : current));
      setFiles((current) => current.filter((staged) => !sentFiles.includes(staged)));
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    // Same as the app composer: Enter sends, Shift+Enter adds a line, IME composition is left alone.
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!event.repeat) void send();
    }
  };
  // As in the app composer: pasted images attach, and other files attach when no text came along.
  const onPaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const pasted = Array.from(event.clipboardData.files);
    const hasImage = pasted.some((file) => file.type.startsWith("image/"));
    if (pasted.length === 0 || (!hasImage && event.clipboardData.getData("text/plain") !== "")) {
      return;
    }
    event.preventDefault();
    addFiles(pasted);
  };
  return (
    <form
      className="flex flex-col gap-2 rounded-3xl border border-border bg-card px-4 pt-3 pb-2.5 shadow-composer dark:shadow-composer-dark"
      onSubmit={(event) => {
        event.preventDefault();
        void send();
      }}
      onDragOver={(event) => {
        if (event.dataTransfer.types.includes("Files")) event.preventDefault();
      }}
      onDrop={(event) => {
        if (event.dataTransfer.files.length === 0) return;
        event.preventDefault();
        addFiles(Array.from(event.dataTransfer.files));
      }}
    >
      {files.length > 0 ? (
        <ul className="flex flex-wrap gap-2" aria-label={gt`Attached files`}>
          {files.map((staged) => (
            <li
              key={staged.key}
              className="flex h-14 min-w-0 items-center gap-2 overflow-hidden rounded-lg border border-border/80 bg-background/70 pe-1"
            >
              {staged.file.type.startsWith("image/") ? (
                <span className="size-14 shrink-0">
                  <StagedImage file={staged.file} />
                </span>
              ) : (
                <span className="flex min-w-0 items-center gap-2 ps-2 text-sm">
                  <PierreEntryIcon pathValue={staged.file.name} kind="file" theme={resolvedTheme} />
                  <span className="max-w-40 truncate">{staged.file.name}</span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {formatAttachmentSize(staged.file.size, m, locale)}
                  </span>
                </span>
              )}
              <Button
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt`Remove ${{ name: staged.file.name }}`}
                onClick={() => {
                  setError(null);
                  setFiles((current) => current.filter((candidate) => candidate !== staged));
                }}
              >
                <XIcon />
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      <textarea
        aria-label={gt({ context: "message input" })`Message`}
        placeholder={gt({ context: "message input" })`Message`}
        rows={2}
        maxLength={GUEST_MESSAGE_MAX_LENGTH}
        value={text}
        disabled={!allowSend}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        className="max-h-60 min-h-12 w-full resize-none bg-transparent text-sm outline-none field-sizing-content placeholder:text-placeholder"
      />
      <div className="flex items-center gap-3">
        <input
          ref={fileInputRef}
          type="file"
          multiple
          hidden
          aria-label={gt`Files to attach`}
          onChange={(event) => {
            addFiles(Array.from(event.target.files ?? []));
            // The same file can be picked again after it is removed.
            event.target.value = "";
          }}
        />
        <ComposerControl
          disabled={!allowSend}
          aria-label={gt`Attach files`}
          onClick={() => fileInputRef.current?.click()}
        >
          <ComposerControlIcon icon={PaperclipIcon} />
        </ComposerControl>
        {model === null ? null : <GuestModelLabel model={model} />}
        {error !== null ? (
          <p role="alert" className="min-w-0 flex-1 text-xs text-destructive">
            {error}
          </p>
        ) : (
          <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
            {allowSend ? <T>Messages go to the agent as you</T> : <T>This link is read only</T>}
          </p>
        )}
        <button
          type="submit"
          aria-label={gt({ context: "verb, sends the message" })`Send`}
          disabled={!allowSend || sending || (text.trim() === "" && files.length === 0)}
          className="flex size-8 shrink-0 cursor-pointer items-center justify-center rounded-full bg-message-action text-message-action-foreground shadow-xs hover:bg-message-action-hover focus-visible:outline-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-64"
        >
          <ArrowUpIcon aria-hidden className="size-4" />
        </button>
      </div>
    </form>
  );
}
