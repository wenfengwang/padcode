import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  type FollowUpQueue,
  queuedChatAttachments,
} from "@t3tools/client-runtime/padcode-follow-up-queue";
import {
  ChatAttachmentId,
  EnvironmentId,
  MessageId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useImperativeHandle, useLayoutEffect, useRef, type RefObject } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  editFollowUp: vi.fn<(...args: ReadonlyArray<unknown>) => Promise<unknown>>(),
  removeFollowUp: vi.fn<(...args: ReadonlyArray<unknown>) => Promise<unknown>>(),
  sendFollowUpNow: vi.fn<(...args: ReadonlyArray<unknown>) => Promise<unknown>>(),
  fetchFollowUpAttachment: vi.fn<(...args: ReadonlyArray<unknown>) => Promise<File>>(),
}));

vi.mock(import("../../padcodeApi"), async (importOriginal) => ({
  ...(await importOriginal()),
  editFollowUp: mocks.editFollowUp as never,
  removeFollowUp: mocks.removeFollowUp as never,
  sendFollowUpNow: mocks.sendFollowUpNow as never,
  fetchFollowUpAttachment: mocks.fetchFollowUpAttachment as never,
}));

vi.mock("../../hooks/useSettings", () => ({
  useEnvironmentIdentificationMode: () => "none",
}));

import { act, render } from "../../../test/render";
import { useComposerDraftStore } from "../../composerDraftStore";
import { AppAtomRegistryProvider } from "../../rpc/atomRegistry";
import { applyFollowUpQueue } from "../../state/followUpQueue";
import { useQueuedRunEdit } from "./useQueuedRunEdit";

const ENV = EnvironmentId.make("agt_env");
const THREAD: ScopedThreadRef = { environmentId: ENV, threadId: ThreadId.make("ses_thread") };
const MESSAGE = "msg_01jq0000000000000000000000";
const RUN = RunId.make(MESSAGE);

type HookResult = ReturnType<typeof useQueuedRunEdit>;

const PNG = { name: "a.png", mediaType: "image/png", size: 3 };

function queueWith(text: string | null, attachments = [PNG]): FollowUpQueue {
  return {
    sessionId: THREAD.threadId,
    revision: text === null ? 9 : 1,
    held: false,
    messages:
      text === null
        ? []
        : [
            {
              messageId: MESSAGE,
              text,
              metadata: {},
              attachments,
              createdAt: "2026-12-10T00:00:00.000Z",
              updatedAt: "2026-12-10T00:00:00.000Z",
              sending: false,
            },
          ],
  };
}

function Harness(props: { readonly hookRef: RefObject<HookResult | null> }) {
  const threadKey = scopedThreadKey(THREAD);
  const currentRouteThreadKeyRef = useRef<string | null>(threadKey);
  useLayoutEffect(() => {
    currentRouteThreadKeyRef.current = threadKey;
  }, [threadKey]);
  const result = useQueuedRunEdit({
    environmentId: ENV,
    routeThreadRef: THREAD,
    currentRouteThreadKeyRef,
    threadDraftTarget: THREAD,
    activeThreadId: THREAD.threadId,
    promptRef: { current: "" },
    composerRef: { current: null },
  });
  useImperativeHandle(props.hookRef, () => result);
  return null;
}

const content = (prompt: string) => ({
  modelSelection: { instanceId: ProviderInstanceId.make("claudeAgent"), model: "sonnet" },
  prompt,
  images: [],
  files: [],
  terminalContexts: [],
  reviewComments: [],
  previewAnnotations: [],
  threadContexts: [],
  environmentContexts: [],
});

async function setup(attachments = [PNG]) {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.fetchFollowUpAttachment.mockResolvedValue(new File(["png"], "a.png"));
  useComposerDraftStore.setState({ draftsByThreadKey: {}, draftThreadsByThreadKey: {} });
  const queue = queueWith("original", attachments);
  applyFollowUpQueue(queue);
  const hook = { current: null as HookResult | null };
  const screen = await render(
    <AppAtomRegistryProvider>
      <Harness hookRef={hook} />
    </AppAtomRegistryProvider>,
  );
  const current = () => {
    if (hook.current === null) throw new Error("hook did not render");
    return hook.current;
  };
  await act(() =>
    current().beginEdit({
      runId: RUN,
      messageId: MessageId.make(MESSAGE),
      text: "original",
      attachments: queuedChatAttachments(queue.messages[0]!),
      updatedAt: "2026-12-10T00:00:00.000Z",
    }),
  );
  return { screen, current };
}

describe("useQueuedRunEdit", () => {
  it("opens the queued text and its stored attachments in the edit draft", async () => {
    const { screen, current } = await setup();
    await using _ = screen;
    expect(current().isEditing).toBe(true);
    expect(useComposerDraftStore.getState().getComposerDraft(current().draftTarget)?.prompt).toBe(
      "original",
    );
    expect(current().editingAttachments?.map(({ attachment }) => attachment.name)).toEqual([
      "a.png",
    ]);
  });

  it("opens a queued raw photo as a file, as the chat shows it once sent", async () => {
    const { screen, current } = await setup([
      { name: "raw.dng", mediaType: "image/x-adobe-dng", size: 4 },
    ]);
    await using _ = screen;
    expect(current().editingAttachments?.map(({ attachment }) => attachment.type)).toEqual([
      "file",
    ]);
  });

  it("saves the edit on the Padcode queue with the kept attachments and closes it", async () => {
    const { screen, current } = await setup();
    await using _ = screen;
    const image = new File(["png"], "a.png", { type: "image/png" });
    mocks.fetchFollowUpAttachment.mockResolvedValue(image);
    mocks.editFollowUp.mockResolvedValue(queueWith("edited"));
    const setThreadError = vi.fn();
    await act(() => current().saveEdit(content("edited"), setThreadError));
    expect(mocks.editFollowUp).toHaveBeenCalledExactlyOnceWith(THREAD.threadId, MESSAGE, {
      ifUpdatedAt: "2026-12-10T00:00:00.000Z",
      text: "edited",
      metadata: { text: "edited" },
      files: [{ name: "a.png", data: image }],
    });
    expect(mocks.fetchFollowUpAttachment).toHaveBeenCalledWith(THREAD.threadId, MESSAGE, {
      index: 0,
      name: "a.png",
    });
    expect(setThreadError).toHaveBeenCalledWith(THREAD.threadId, null);
    expect(current().isEditing).toBe(false);
    expect(mocks.sendFollowUpNow).not.toHaveBeenCalled();
  });

  it("saves an added attachment named like a kept one under a name of its own", async () => {
    const { screen, current } = await setup();
    await using _ = screen;
    const kept = new File(["png"], "a.png", { type: "image/png" });
    const added = new File(["other png"], "A.png", { type: "image/png" });
    mocks.fetchFollowUpAttachment.mockResolvedValue(kept);
    mocks.editFollowUp.mockResolvedValue(queueWith("edited"));
    await act(() =>
      current().saveEdit(
        {
          ...content("edited"),
          images: [
            {
              type: "image",
              id: ChatAttachmentId.make("added"),
              name: added.name,
              mimeType: added.type,
              sizeBytes: added.size,
              previewUrl: "blob:added",
              file: added,
            },
          ],
        },
        () => {},
      ),
    );
    expect(mocks.editFollowUp.mock.calls[0]?.[2]).toMatchObject({
      files: [
        { name: "a.png", data: kept },
        { name: "A-2.png", data: added },
      ],
    });
  });

  it("steers the saved message when saved with the alternate steer action", async () => {
    const { screen, current } = await setup();
    await using _ = screen;
    await act(() => current().removeEditingAttachment(`${MESSAGE}:0`));
    mocks.editFollowUp.mockResolvedValue(queueWith("now"));
    mocks.sendFollowUpNow.mockResolvedValue(queueWith(null));
    await act(() =>
      current().saveEdit(content("now"), () => {}, {
        dispatchMode: "steer",
        submissionIntent: "alternate",
      }),
    );
    expect(mocks.editFollowUp.mock.calls[0]?.[2]).toMatchObject({ files: [] });
    expect(mocks.sendFollowUpNow).toHaveBeenCalledExactlyOnceWith(THREAD.threadId, MESSAGE);
  });

  it("keeps a changed edit in the thread draft when the message leaves the queue", async () => {
    const { screen, current } = await setup();
    await using _ = screen;
    await act(() =>
      useComposerDraftStore.getState().setPrompt(current().draftTarget, "changed while queued"),
    );
    await act(() => applyFollowUpQueue(queueWith(null)));
    expect(current().isEditing).toBe(false);
    expect(useComposerDraftStore.getState().getComposerDraft(THREAD)?.prompt).toBe(
      "changed while queued",
    );
  });
});
