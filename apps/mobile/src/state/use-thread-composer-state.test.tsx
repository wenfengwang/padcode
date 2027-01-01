import { installTestComposer } from "../testing/composerAccount";
import { RegistryContext } from "@effect/atom-react";
import { savePaddockModelPick } from "@t3tools/client-runtime/paddock-session-config";
import { PaddockConnectionError, PaddockError, type PaddockClient } from "@paddockai/client";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { paddockMessageMetadata } from "@t3tools/client-runtime/paddock-timeline";
import {
  ComposerContextId,
  EnvironmentId,
  OrchestrationMessageContext,
  ThreadId,
} from "@t3tools/contracts";
import {
  collectComposerContextReferences,
  formatComposerContextReference,
} from "@t3tools/shared/composerContextReferences";
import * as Schema from "effect/Schema";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  create: vi.fn<(request: Record<string, unknown>) => Promise<unknown>>(),
  dispatch: vi.fn(),
  shownThreadId: "ses_old",
  pending: [] as unknown[],
  queue: [] as unknown[],
  followUps: [] as unknown[],
}));

vi.mock("@paddockai/react", () => {
  const composer = {
    text: "",
    get pending() {
      return harness.pending;
    },
    attachments: [],
    attachmentProblem: null,
    setText: () => {},
    send: () => {},
    removeAttachment: () => {},
    addAttachments: () => {},
    retry: () => {},
    discard: () => {},
  };
  const layer = {
    model: null,
    smallModel: null,
    effort: null,
    speed: null,
    permissionMode: null,
    rules: null,
    env: {},
    mcpServers: [],
    plugins: [],
    marketplaces: [],
    skills: [],
    askUserTimeout: null,
  };
  const session = {
    id: "ses_old",
    agentId: "agt_1",
    harness: "claude-code",
    cwd: "/home/user/workspace/app",
    metadata: {},
    config: {
      model: "claude-sonnet-5-5",
      smallModel: null,
      effort: "high",
      speed: null,
      permissionMode: "bypass",
      askUserTimeout: null,
    },
  };
  const client = {
    agent: () => ({
      sessions: { create: (request: Record<string, unknown>) => harness.create(request) },
    }),
    session: () => ({
      config: {
        update: async () => ({}),
        get: async () => ({
          template: null,
          agent: { ...layer, effort: "high", permissionMode: "bypass" },
          session: { ...layer, model: "claude-sonnet-5-5" },
          merged: session.config,
        }),
      },
    }),
  };
  return {
    useSession: () => ({ session, connection: "live", compact: async () => {} }),
    useComposer: () => composer,
    usePaddock: () => client,
  };
});
vi.mock("@react-navigation/native", () => ({
  CommonActions: {
    setParams: (params: object) => ({ type: "SET_PARAMS", payload: { params } }),
  },
  useNavigation: () => ({
    dispatch: harness.dispatch,
    getState: () => ({
      routes: [
        { key: "thread-route", name: "Thread", params: { threadId: harness.shownThreadId } },
      ],
    }),
  }),
  useRoute: () => ({ key: "thread-route", name: "Thread" }),
}));
vi.mock("../components/ui/Dialog", () => ({ alert: vi.fn(), confirm: vi.fn() }));
vi.mock("../lib/uuid", () => ({ uuidv4: () => "uuid" }));
vi.mock("./followUpQueue", () => ({
  getFollowUpQueue: () => ({ messages: [], held: false }),
  queueFollowUp: vi.fn(),
  readQueuedEditAttachments: vi.fn(),
  replaceFollowUp: vi.fn(),
  resumeFollowUpQueue: vi.fn(),
  useFollowUpQueue: () => ({ messages: harness.followUps, held: false }),
}));
vi.mock("./preferences", async () => {
  const { Atom, AsyncResult } = await import("effect/reactivity");
  return { mobilePreferencesAtom: Atom.make(AsyncResult.initial()) };
});
vi.mock("./use-composer-attachment-actions", () => ({ useComposerAttachmentActions: () => ({}) }));
vi.mock("./paddockDraftAttachments", () => ({ readDraftAttachmentInputs: async () => [] }));
vi.mock("./use-remote-environment-registry", () => ({ setPendingConnectionError: vi.fn() }));
vi.mock("./environmentCapabilities", () => ({ useEnvironmentCapability: () => false }));
vi.mock("../padcodeApi", () => ({ toPadcodeApiError: (error: unknown) => error }));
vi.mock("../lib/threadActivity", () => ({
  buildThreadFeed: () => [],
  createThreadFeedCache: () => ({}),
}));
vi.mock("expo-file-system", () => ({
  Directory: class {
    create() {}
  },
  File: class {
    exists = false;
    create() {}
    write() {}
    moveSync() {}
  },
  Paths: { document: { uri: "file:///documents" } },
}));

import { alert, confirm } from "../components/ui/Dialog";
import { scopedThreadKey } from "../lib/scopedEntities";
import { appAtomRegistry } from "./atom-registry";
import {
  appendComposerDraftAttachments,
  clearComposerDraft,
  getComposerDraftSnapshot,
  isFreshSessionPending,
  setComposerDraftText,
  setFreshSessionPending,
  waitForComposerDraftsLoaded,
} from "./use-composer-drafts";
import { useThreadComposerState } from "./use-thread-composer-state";

installTestComposer();

const decodeMessageContext = Schema.decodeSync(OrchestrationMessageContext);
const environmentId = EnvironmentId.make("agt_1");
const thread = {
  environmentId,
  id: ThreadId.make("ses_old"),
  runtime: null,
  latestRun: null,
  modelSelection: { instanceId: "claude-code", model: "claude-sonnet-5-5" },
  runtimeMode: "full-access",
} as unknown as EnvironmentThreadShell;
const threadKey = scopedThreadKey(environmentId, thread.id);

async function renderComposerState() {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  await waitForComposerDraftsLoaded();
  let state: ReturnType<typeof useThreadComposerState> | undefined;
  function Probe() {
    state = useThreadComposerState({
      thread,
      live: null,
      timeline: { nodes: [], visibleTurnItems: [], queue: harness.queue } as never,
      serverConfig: null,
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  await act(async () =>
    root.render(
      <RegistryContext.Provider value={appAtomRegistry}>
        <Probe />
      </RegistryContext.Provider>,
    ),
  );
  return {
    state: () => state!,
    send: () => act(() => state!.onSendMessage(undefined, undefined, true)),
    start: (stillSendable?: () => boolean) =>
      state!.onSendMessage(undefined, undefined, true, stillSendable),
    [Symbol.dispose]: () => {
      act(() => root.unmount());
    },
  };
}

function setup() {
  harness.create.mockReset();
  harness.dispatch.mockReset();
  harness.shownThreadId = "ses_old";
  harness.pending = [];
  harness.queue = [];
  harness.followUps = [];
  vi.mocked(alert).mockReset();
  vi.mocked(confirm).mockReset();
  setFreshSessionPending(threadKey, false);
  setComposerDraftText(threadKey, "");
}

const sentMessageIds = () =>
  harness.create.mock.calls.map(
    ([request]) => (request.message as { messageId: string }).messageId,
  );

it.each(["text", "attachment", "thread switch"])(
  "does not send or clear a later %s edit while a model save is pending",
  async (edit) => {
    setup();
    using composerState = await renderComposerState();
    const pending = Promise.withResolvers<void>();
    const client = {
      session: () => ({ config: { update: () => pending.promise } }),
    } as unknown as PaddockClient;
    const saving = savePaddockModelPick(client, thread.id, thread.modelSelection, "model");
    act(() => {
      setFreshSessionPending(threadKey, true);
      setComposerDraftText(threadKey, "send this");
    });
    harness.create.mockResolvedValueOnce({
      session: { id: "ses_new" },
      created: true,
      messageId: "msg_new",
    });
    const scope = new AbortController();
    const sent = composerState.start(() => !scope.signal.aborted);
    await act(async () => {
      if (edit === "thread switch") {
        scope.abort();
        return;
      }
      if (edit === "text") setComposerDraftText(threadKey, "not submitted");
      else
        appendComposerDraftAttachments(threadKey, [
          {
            type: "file",
            id: "later",
            name: "later.txt",
            mimeType: "text/plain",
            sizeBytes: 5,
            fileUri: "file:///later.txt",
          },
        ]);
    });
    const edited = getComposerDraftSnapshot(threadKey);
    pending.resolve();
    await saving;
    const result = await sent;
    expect(harness.create).not.toHaveBeenCalled();
    expect(result).toBeNull();
    expect(getComposerDraftSnapshot(threadKey)).toEqual(edited);
    act(() => clearComposerDraft(threadKey));
  },
);

it("a successful effort save cannot send the draft after a failed model switch", async () => {
  setup();
  setFreshSessionPending(threadKey, true);
  setComposerDraftText(threadKey, "original");
  using composerState = await renderComposerState();
  const pending = Promise.withResolvers<void>();
  const update = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({});
  const client = { session: () => ({ config: { update } }) } as unknown as PaddockClient;
  const pick = { ...thread.modelSelection, model: "new-model" };
  const model = savePaddockModelPick(client, thread.id, pick, "model");
  const effort = savePaddockModelPick(
    client,
    thread.id,
    { ...pick, options: [{ id: "effort", value: "max" }] },
    "effort",
  );
  harness.create.mockResolvedValueOnce({
    session: { id: "ses_new" },
    created: true,
    messageId: "msg_new",
  });
  const sent = composerState.start();
  pending.reject(new Error("model refused"));
  await expect(model).rejects.toThrow("model refused");
  await effort;
  expect(await sent).toBeNull();
  expect(alert).toHaveBeenCalledWith("Message not sent");
  expect(getComposerDraftSnapshot(threadKey).text).toBe("original");
  expect(harness.create).not.toHaveBeenCalled();
  await savePaddockModelPick(client, thread.id, pick, "model");
  expect(await composerState.send()).toBe("msg_new");
  expect(harness.create).toHaveBeenCalledTimes(1);
});

it("a typed /clear arms the thread, and the next message starts the linked session and opens it", async () => {
  setup();
  using composerState = await renderComposerState();
  setComposerDraftText(threadKey, "/clear");
  expect(await composerState.send()).toBeNull();
  expect(isFreshSessionPending(threadKey)).toBe(true);
  expect(getComposerDraftSnapshot(threadKey).text).toBe("");
  expect(harness.create).not.toHaveBeenCalled();

  harness.create.mockResolvedValueOnce({
    session: { id: "ses_new" },
    created: true,
    messageId: "msg_new",
  });
  setComposerDraftText(threadKey, "start over");
  expect(await composerState.send()).toBe("msg_new");
  expect(harness.create).toHaveBeenCalledWith(
    expect.objectContaining({
      harness: "claude-code",
      cwd: "app",
      config: { model: "claude-sonnet-5-5" },
      metadata: { clearedFrom: "ses_old" },
      message: expect.objectContaining({ text: "start over" }),
    }),
  );
  const [request] = harness.create.mock.calls[0]!;
  expect(request.externalId).toBe(sentMessageIds()[0]);
  expect(isFreshSessionPending(threadKey)).toBe(false);
  expect(getComposerDraftSnapshot(threadKey).text).toBe("");
  expect(harness.dispatch).toHaveBeenCalledWith({
    type: "SET_PARAMS",
    payload: { params: { draft: undefined, environmentId: "agt_1", threadId: "ses_new" } },
  });
});

it("a failed /clear send keeps the arm and the draft, and resends the same message until the draft changes", async () => {
  setup();
  using composerState = await renderComposerState();
  setFreshSessionPending(threadKey, true);
  setComposerDraftText(threadKey, "start over");

  harness.create.mockRejectedValueOnce(new PaddockConnectionError("dropped"));
  expect(await composerState.send()).toBeNull();
  expect(alert).toHaveBeenLastCalledWith(
    "Message not confirmed",
    "Send again to retry. If it already went through, it won't be sent twice.",
  );
  harness.create.mockRejectedValueOnce(
    new PaddockError({ status: 400, code: "invalid_request", message: "bad cwd", reason: null }),
  );
  expect(await composerState.send()).toBeNull();
  expect(alert).toHaveBeenLastCalledWith("Message not sent", "bad cwd");
  expect(isFreshSessionPending(threadKey)).toBe(true);
  expect(getComposerDraftSnapshot(threadKey).text).toBe("start over");
  expect(new Set(sentMessageIds()).size).toBe(1);

  setComposerDraftText(threadKey, "start over, differently");
  harness.shownThreadId = "ses_elsewhere";
  harness.create.mockResolvedValueOnce({
    session: { id: "ses_new" },
    created: true,
    messageId: null,
  });
  const messageId = await composerState.send();
  expect(new Set(sentMessageIds()).size).toBe(2);
  expect(messageId).toBe(sentMessageIds()[2]);
  expect(isFreshSessionPending(threadKey)).toBe(false);
  expect(harness.dispatch).not.toHaveBeenCalled();
});

it("a /clear resend after leaving the thread keeps its message id, and a send while one is out is refused", async () => {
  setup();
  setFreshSessionPending(threadKey, true);
  setComposerDraftText(threadKey, "start over");
  {
    using first = await renderComposerState();
    harness.create.mockRejectedValueOnce(new PaddockConnectionError("dropped"));
    expect(await first.send()).toBeNull();
  }

  let settle: (value: unknown) => void = () => {};
  harness.create.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        settle = resolve;
      }),
  );
  let out: Promise<unknown>;
  {
    using second = await renderComposerState();
    out = second.start();
    await vi.waitFor(() => expect(harness.create).toHaveBeenCalledTimes(2));
  }
  expect(new Set(sentMessageIds()).size).toBe(1);

  {
    using third = await renderComposerState();
    expect(await third.send()).toBeNull();
    expect(alert).toHaveBeenLastCalledWith(
      "Still sending your previous message.",
      "Send again once it goes through or fails.",
    );
    expect(harness.create).toHaveBeenCalledTimes(2);
  }

  settle({ session: { id: "ses_new" }, created: true, messageId: "msg_new" });
  expect(await out).toBe("msg_new");
  expect(isFreshSessionPending(threadKey)).toBe(false);
  expect(getComposerDraftSnapshot(threadKey).text).toBe("");
});

it("a failed send says whether Paddock refused it or its outcome is unknown", async () => {
  setup();
  const failed = (messageId: string, error: unknown) => ({
    messageId,
    text: "hello",
    attachments: [],
    metadata: null,
    state: "failed",
    error,
  });
  harness.pending = [
    failed("msg_dropped", new PaddockConnectionError("dropped")),
    failed(
      "msg_refused",
      new PaddockError({ status: 400, code: "invalid_request", message: "too long", reason: null }),
    ),
  ];
  using _composerState = await renderComposerState();
  expect(
    vi.mocked(confirm).mock.calls.map(([options]) => [options.title, options.message]),
  ).toEqual([
    [
      "Message not confirmed",
      "Send again to retry. If it already went through, it won't be sent twice.",
    ],
    ["Message not sent", "too long"],
  ]);
});

it("a queued message keeps its context and attachments, read from Paddock or from the follow-up queue", async () => {
  setup();
  const context = decodeMessageContext({
    version: 1,
    records: [
      {
        version: 1,
        contextId: "ctx_shot",
        kind: "image",
        label: "shot.png",
        attachmentId: "local-shot",
        name: "shot.png",
        mimeType: "image/png",
        sizeBytes: 3,
      },
    ],
  });
  const written = `see ${formatComposerContextReference({
    kind: "image",
    contextId: ComposerContextId.make("ctx_shot"),
    label: "shot.png",
  })}`;
  const at = { occurredAt: "2026-12-16T10:00:00.000Z", recordedAt: "2026-12-16T10:00:00.000Z" };
  const queued = (id: string, text: string, metadata: Record<string, unknown>) => ({
    id,
    state: "queued",
    actor: { kind: "user", id: "usr_1", name: null },
    message: {
      id,
      kind: "user.text",
      text,
      replyTo: null,
      metadata,
      attachments: [{ name: "shot.png", mediaType: "image/png", size: 3 }],
    },
    at,
  });
  harness.queue = [
    { input: queued("msg_image", "", {}), delivery: "steer" },
    {
      input: queued("msg_chip", written, paddockMessageMetadata(written, context)),
      delivery: "next_turn",
    },
  ];
  harness.followUps = [
    {
      messageId: "msg_follow",
      text: written,
      metadata: paddockMessageMetadata(written, context),
      attachments: [{ name: "shot.png", mediaType: "image/png", size: 3 }],
      createdAt: "2026-12-16T10:01:00.000Z",
      updatedAt: "2026-12-16T10:01:00.000Z",
      sending: false,
    },
  ];
  using composerState = await renderComposerState();
  const [imageOnly, withChip, followUp] = composerState.state().selectedThreadQueuedMessages;
  expect(composerState.state()).toMatchObject({
    selectedThreadQueuedCount: 1,
    selectedThreadSentCount: 2,
  });
  expect(imageOnly).toMatchObject({
    messageId: "msg_image",
    paddockDelivery: "steer",
    text: "",
    sentAttachments: [{ type: "image", id: "msg_image-0", name: "shot.png" }],
  });
  expect(withChip).toMatchObject({
    paddockDelivery: "next_turn",
    text: written,
    sentAttachments: [{ type: "image", id: "msg_chip-0", name: "shot.png" }],
  });
  expect(withChip?.context?.records).toEqual([
    expect.objectContaining({ contextId: "ctx_shot", attachmentId: "msg_chip-0" }),
  ]);
  for (const message of [withChip, followUp]) {
    const [reference] = collectComposerContextReferences(message?.text ?? "");
    expect(reference?.contextId).toBe("ctx_shot");
    expect(message?.context?.records.map((record) => record.contextId)).toEqual(["ctx_shot"]);
  }
  expect(imageOnly?.followUpUpdatedAt).toBeUndefined();
  expect(followUp?.paddockDelivery).toBeUndefined();
  expect(followUp).toMatchObject({
    messageId: "msg_follow",
    followUpUpdatedAt: "2026-12-16T10:01:00.000Z",
    sentAttachments: [{ type: "image", id: "msg_follow:0", name: "shot.png" }],
  });
  expect(followUp?.context?.records).toEqual([
    expect.objectContaining({ contextId: "ctx_shot", attachmentId: "msg_follow:0" }),
  ]);
});
