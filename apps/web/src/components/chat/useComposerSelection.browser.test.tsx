import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type ServerProvider,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

const mocks = vi.hoisted(() => ({
  update: null as ((sessionId: string, patch: unknown) => Promise<unknown>) | null,
}));

vi.mock(import("@paddockai/react"), async (original) => ({
  ...(await original()),
  usePaddock: (() => ({
    session: (sessionId: string) => ({
      config: { update: (patch: unknown) => mocks.update?.(sessionId, patch) },
    }),
  })) as never,
}));

vi.mock(import("../../state/threads"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    environmentThreadShells: {
      ...actual.environmentThreadShells,
      threadShellAtom: ((ref: { threadId: string }) => shellAtom(ref.threadId)) as never,
    },
  };
});

import { render } from "../../../test/render";
import {
  deriveEffectiveComposerModelState,
  queuedRunEditDraftId,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { useComposerSelection } from "./useComposerSelection";

const shellAtom = Atom.family((_threadId: string) => Atom.make<unknown>(null).pipe(Atom.keepAlive));

function setup() {
  const update = vi.fn<(sessionId: string, patch: unknown) => Promise<unknown>>();
  update.mockResolvedValue(undefined);
  mocks.update = update;
  return { update };
}

const environmentId = EnvironmentId.make("environment-local");
const cursor = ProviderInstanceId.make("cursor");
const stored = createModelSelection(cursor, "claude-opus-5-5", [{ id: "effort", value: "medium" }]);

const providers: ReadonlyArray<ServerProvider> = [
  {
    instanceId: cursor,
    driver: ProviderDriverKind.make("cursor"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00.000Z",
    models: [{ slug: "auto-smart", name: "Auto", isCustom: false, capabilities: {} }],
    slashCommands: [],
    skills: [],
  },
];

// The hook reads only the thread's identity and stored selection.
function cursorThread(id: string) {
  return { environmentId, id: ThreadId.make(id), modelSelection: stored } as EnvironmentThreadShell;
}

function Picker(props: {
  thread: EnvironmentThreadShell;
  runtime: Parameters<typeof useComposerSelection>[0]["activeRuntime"];
  model?: string;
  draftTarget?: Parameters<typeof useComposerSelection>[0]["composerDraftTarget"];
}) {
  const { onProviderModelSelectStable } = useSelection(
    props.thread,
    props.runtime,
    props.draftTarget,
  );
  return (
    <button
      type="button"
      onClick={() => onProviderModelSelectStable(cursor, props.model ?? stored.model)}
    >
      Pick the model
    </button>
  );
}

function PermissionsPicker(props: {
  thread: EnvironmentThreadShell;
  isLocalDraftThread?: boolean;
}) {
  const { handleRuntimeModeChangeStable } = useSelection(
    props.thread,
    null,
    undefined,
    props.isLocalDraftThread,
  );
  return (
    <button type="button" onClick={() => handleRuntimeModeChangeStable("auto-accept-edits")}>
      Pick Workspace
    </button>
  );
}

function useSelection(
  thread: EnvironmentThreadShell,
  runtime: Parameters<typeof useComposerSelection>[0]["activeRuntime"],
  draftTarget?: Parameters<typeof useComposerSelection>[0]["composerDraftTarget"],
  isLocalDraftThread = false,
) {
  return useComposerSelection({
    environmentId,
    composerDraftTarget: draftTarget ?? scopeThreadRef(environmentId, thread.id),
    draftThread: null,
    activeThread: thread,
    activeRuntime: runtime,
    activeProjectSettings: { settings: { newWorktreesStartFromOrigin: false } },
    settings: DEFAULT_UNIFIED_SETTINGS,
    providerStatuses: providers,
    lockedProvider: null,
    supportsProviderSwitchingViaHandoff: true,
    multipleModelSelections: null,
    runtimeMode: "full-access",
    isLocalDraftThread,
    canOverrideServerThreadEnvMode: false,
    setPendingServerThreadEnvModeEntry: () => {},
    setPendingServerThreadStartFromOriginByThreadId: () => {},
    scheduleComposerFocus: () => {},
  });
}

it("keeps a Cursor thread's stored model and options when the user re-picks its unavailable row", async () => {
  setup();
  const thread = cursorThread("thread-cursor");
  await using _screen = await render(<Picker thread={thread} runtime={null} />);
  await page.getByRole("button", { name: "Pick the model" }).click();

  await vi.waitFor(() => {
    const draft = useComposerDraftStore
      .getState()
      .getComposerDraft(scopeThreadRef(environmentId, thread.id));
    expect(draft?.modelSelectionByProvider[cursor] ?? thread.modelSelection).toEqual(stored);
  });
});

it("switches back to the thread's stored model while the session runs on another instance", async () => {
  const { update } = setup();
  // The save stays in flight, so the draft still holds the pick it is saving.
  update.mockReturnValue(new Promise(() => {}));
  const thread = cursorThread("thread-cursor-handoff");
  const runtime = { providerInstanceId: ProviderInstanceId.make("codex") } as Parameters<
    typeof useComposerSelection
  >[0]["activeRuntime"];
  await using _screen = await render(<Picker thread={thread} runtime={runtime} />);
  await page.getByRole("button", { name: "Pick the model" }).click();

  await vi.waitFor(() => {
    const draft = useComposerDraftStore
      .getState()
      .getComposerDraft(scopeThreadRef(environmentId, thread.id));
    expect(draft?.activeProvider).toBe(cursor);
    expect(
      deriveEffectiveComposerModelState({
        draft,
        threadStarted: true,
        providers,
        selectedProvider: ProviderDriverKind.make("cursor"),
        selectedInstanceId: cursor,
        threadModelSelection: thread.modelSelection,
        projectModelSelection: null,
        settings: DEFAULT_UNIFIED_SETTINGS,
      }),
    ).toEqual({ selectedModel: stored.model, modelOptions: { [cursor]: stored.options } });
  });
  expect(update).toHaveBeenCalledWith(thread.id, { model: stored.model, effort: "medium" });
});

it("saves a re-picked model again when its first save failed", async () => {
  const { update } = setup();
  update.mockRejectedValueOnce(new Error("offline"));
  const thread = cursorThread("thread-cursor-retry");
  await using _screen = await render(<Picker thread={thread} runtime={null} model="auto-smart" />);
  const pick = page.getByRole("button", { name: "Pick the model" });
  await pick.click();
  await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  await pick.click();

  const autoSave = [thread.id, expect.objectContaining({ model: "auto-smart" })];
  await vi.waitFor(() => expect(update.mock.calls).toEqual([autoSave, autoSave]));
});

it("saves a pick of a seeded model the started thread does not show", async () => {
  const { update } = setup();
  const thread = cursorThread("thread-cursor-seeded");
  useComposerDraftStore
    .getState()
    .setModelSelection(
      scopeThreadRef(environmentId, thread.id),
      createModelSelection(cursor, "auto-smart"),
    );
  await using _screen = await render(<Picker thread={thread} runtime={null} model="auto-smart" />);
  await page.getByRole("button", { name: "Pick the model" }).click();

  await vi.waitFor(() =>
    expect(update).toHaveBeenCalledWith(
      thread.id,
      expect.objectContaining({ model: "auto-smart" }),
    ),
  );
});

it("keeps a queued edit's model pick in its own draft", async () => {
  const { update } = setup();
  const thread = cursorThread("thread-queued-edit");
  const threadRef = scopeThreadRef(environmentId, thread.id);
  const draftTarget = queuedRunEditDraftId(threadRef, RunId.make("queued-run"));
  await using _screen = await render(
    <Picker thread={thread} runtime={null} model="auto-smart" draftTarget={draftTarget} />,
  );
  await page.getByRole("button", { name: "Pick the model" }).click();
  const store = useComposerDraftStore.getState();
  expect(store.getComposerDraft(draftTarget)?.modelSelectionByProvider[cursor]?.model).toBe(
    "auto-smart",
  );
  expect(store.getComposerDraft(threadRef)).toBeNull();
  expect(update).not.toHaveBeenCalled();
});

it("sets a started thread's permissions as soon as the user picks them, so a running turn takes them", async () => {
  const { update } = setup();
  const thread = cursorThread("thread-permissions");
  await using _screen = await render(<PermissionsPicker thread={thread} />);
  await page.getByRole("button", { name: "Pick Workspace" }).click();

  await vi.waitFor(() =>
    expect(update).toHaveBeenCalledWith(thread.id, { permissionMode: "workspace" }),
  );
});

it("keeps a local draft's permissions in the draft until it is sent", async () => {
  const { update } = setup();
  const thread = cursorThread("thread-permissions-draft");
  await using _screen = await render(<PermissionsPicker thread={thread} isLocalDraftThread />);
  await page.getByRole("button", { name: "Pick Workspace" }).click();

  expect(
    useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(environmentId, thread.id))
      ?.runtimeMode,
  ).toBe("auto-accept-edits");
  expect(update).not.toHaveBeenCalled();
});
