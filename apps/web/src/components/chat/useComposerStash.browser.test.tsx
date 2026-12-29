import {
  EnvironmentId,
  PROVIDER_SEND_TURN_MAX_ATTACHMENTS,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts";
import { useState } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import {
  type ComposerFileAttachment,
  DraftId,
  hydrateImagesFromPersisted,
  useComposerDraftStore,
} from "../../composerDraftStore";
import { dismissContextMenu, showContextMenuFallback } from "../../contextMenuFallback";
import { removeLocalStorageItem } from "../../hooks/useLocalStorage";
import { isMacPlatform } from "../../lib/utils";
import {
  MAX_STASH_ENTRIES,
  promptStashStorageKey,
  usePromptStashStore,
  writePromptStashStorageForTest,
} from "../../promptStashStore";
import {
  addPreparingComposerImages,
  countPreparingComposerImages,
  removePreparingComposerImages,
} from "./preparingComposerImages";
import { BackgroundThreadContext } from "./backgroundThread";
import { ComposerCodeBlockLanguagePicker } from "./ComposerCodeBlockLanguagePicker";
import { useChatShortcuts } from "./useChatShortcuts";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { ToastProvider } from "../ui/toast";
import { type QueuedMessageStashMove, useComposerStash } from "./useComposerStash";
import { activatePadcodeAccount } from "../../state/padcodeAuth";
import { fileContextReference } from "../../lib/composerContextRecords";
import {
  collectInlineContextIds,
  formatInlineContextReference,
} from "../../lib/composerContextReferences";

activatePadcodeAccount({
  status: "authenticated",
  me: {
    userId: "test",
    projectId: "shared",
    email: "test@example.test",
    paddockBaseUrl: "https://example.test",
  },
});
const PROMPT_STASH_STORAGE_KEY = promptStashStorageKey("test");
const stashFiles = usePromptStashStore.getState().files;

type StashInput = Parameters<typeof useComposerStash>[0];

function Harness({ input }: { input: StashInput }) {
  useComposerStash(input);
  return null;
}

it("keeps the draft when stashing while a pasted image is still compressing", async () => {
  const target = DraftId.make("stash-preparing-image");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  addPreparingComposerImages(target, [
    {
      id: "pasted",
      name: "shot.png",
      file: new File(["png"], "shot.png", { type: "image/png" }),
      hidden: false,
    },
  ]);
  using _preparing = {
    [Symbol.dispose]: () => removePreparingComposerImages(target, new Set(["pasted"])),
  };
  const environmentId = EnvironmentId.make("stash-env");
  const promptRef = { current: "Describe this screenshot" };
  const input = {
    composerDraftTarget: target,
    promptRef,
    readAttachmentDraft: () => ({ images: [], files: [] }),
    readTerminalContexts: () => [],
    routeThreadRef: { environmentId, threadId: ThreadId.make("stash-thread") },
    projectSelectionRequired: false,
    pendingUserInputs: [],
    activePendingProgress: null,
    prompt: promptRef.current,
    composerMenuOpen: false,
    isComposerCollapsedMobile: false,
    composerPreviewAnnotations: [],
    composerReviewComments: [],
    composerThreadContexts: [],
    attachmentTargetKey: target,
    isComposerDraftTargetOpen: () => true,
    composerEditorRef: { current: null },
    isRevertingCheckpoint: () => false,
    pendingThreadImportsRef: { current: new Map() },
    setComposerCursor: vi.fn(),
    setComposerTrigger: vi.fn(),
    importContextRecords: () => new Map(),
    expandMobileComposer: vi.fn(),
  } satisfies StashInput;
  await using _screen = await render(<Harness input={input} />);

  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  await act(() => {
    window.dispatchEvent(
      new KeyboardEvent("keydown", { key: "s", ...mod, bubbles: true, cancelable: true }),
    );
  });

  expect(usePromptStashStore.getState().entries).toEqual([]);
  expect(promptRef.current).toBe("Describe this screenshot");
  expect(countPreparingComposerImages(target)).toBe(1);
});

it("keeps the stash entry when Mod+S is pressed on an image-only draft that is still compressing", async () => {
  const target = DraftId.make("stash-preparing-image-only");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const promptRef = { current: "saved" };
  await using _screen = await render(<Harness input={queuedEditInput(target, promptRef)} />);
  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual(["saved"]);
  });
  expect(promptRef.current).toBe("");

  addPreparingComposerImages(target, [
    {
      id: "pasted",
      name: "shot.png",
      file: new File(["png"], "shot.png", { type: "image/png" }),
      hidden: false,
    },
  ]);
  using _preparing = {
    [Symbol.dispose]: () => removePreparingComposerImages(target, new Set(["pasted"])),
  };
  await act(pressStashShortcut);

  expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual(["saved"]);
  expect(promptRef.current).toBe("");
  expect(countPreparingComposerImages(target)).toBe(1);
});

it("stashes a side chat's prompt when Mod+S is pressed inside its pane", async () => {
  const target = DraftId.make("stash-side-chat");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const environmentId = EnvironmentId.make("stash-env");
  const promptRef = { current: "Side chat question" };
  const input = {
    composerDraftTarget: target,
    promptRef,
    readAttachmentDraft: () => ({ images: [], files: [] }),
    readTerminalContexts: () => [],
    routeThreadRef: { environmentId, threadId: ThreadId.make("stash-side-thread") },
    projectSelectionRequired: false,
    pendingUserInputs: [],
    activePendingProgress: null,
    prompt: promptRef.current,
    composerMenuOpen: false,
    isComposerCollapsedMobile: false,
    composerPreviewAnnotations: [],
    composerReviewComments: [],
    composerThreadContexts: [],
    attachmentTargetKey: target,
    isComposerDraftTargetOpen: () => true,
    composerEditorRef: { current: null },
    isRevertingCheckpoint: () => false,
    pendingThreadImportsRef: { current: new Map() },
    setComposerCursor: vi.fn(),
    setComposerTrigger: vi.fn(),
    importContextRecords: () => new Map(),
    expandMobileComposer: vi.fn(),
  } satisfies StashInput;
  // SideThreadPane renders an on-screen side chat this way (inside RightPanelSheet on narrow layouts).
  await using screen = await render(
    <BackgroundThreadContext value>
      <div role="dialog" data-slot="sheet-popup" data-open="">
        <div data-side-chat-pane="stash-side-thread">
          <textarea aria-label="Side chat composer" data-testid="composer-editor" />
          <Harness input={input} />
        </div>
      </div>
    </BackgroundThreadContext>,
  );

  const composer = screen.container.querySelector("textarea")!;
  composer.focus();
  await expect.element(composer).toHaveFocus();
  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  const event = new KeyboardEvent("keydown", { key: "s", ...mod, bubbles: true, cancelable: true });
  await act(() => {
    composer.dispatchEvent(event);
  });

  await vi.waitFor(() => {
    expect(event.defaultPrevented).toBe(true);
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Side chat question",
    ]);
  });
});

// The side chat's shortcut hook, which records the pane whose composer opened a portalled popup.
function SideChatPane(props: { input: StashInput }) {
  const [composerElement, setComposerElement] = useState<HTMLElement | null>(null);
  useChatShortcuts({
    enabled: true,
    embedded: true,
    composerElement,
    keybindings: [],
    scriptKeybindings: [],
    getShortcutContext: () => ({
      terminalFocus: false,
      terminalOpen: false,
      previewFocus: false,
      previewOpen: false,
      isWeb: true,
      isDesktop: false,
      modelPickerOpen: false,
    }),
    threadFindActive: false,
    composerRef: { current: null },
    branchToolbarRef: { current: null },
    closeThreadFind: () => {},
    commands: {},
    fallback: () => undefined,
  });
  return (
    <BackgroundThreadContext value>
      <div data-side-chat-pane="stash-side-thread">
        <Menu>
          <MenuTrigger>Side chat actions</MenuTrigger>
          <MenuPopup>
            <MenuItem>Copy</MenuItem>
          </MenuPopup>
        </Menu>
        <div ref={setComposerElement}>
          <textarea aria-label="Side chat composer" data-testid="composer-editor" />
          <ComposerCodeBlockLanguagePicker
            language="text"
            theme="light"
            disabled={false}
            onChange={() => {}}
          />
        </div>
        <Harness input={props.input} />
      </div>
    </BackgroundThreadContext>
  );
}

it("stashes the side chat's prompt, not the main one, from a popup its composer opened", async () => {
  const mainTarget = DraftId.make("stash-main-chat");
  const sideTarget = DraftId.make("stash-side-chat-popup");
  using _drafts = {
    [Symbol.dispose]: () => {
      useComposerDraftStore.getState().clearComposerContent(mainTarget);
      useComposerDraftStore.getState().clearComposerContent(sideTarget);
    },
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const mainPrompt = { current: "Main draft" };
  const sidePrompt = { current: "Side chat snippet" };
  await using screen = await render(
    <>
      <Harness input={queuedEditInput(mainTarget, mainPrompt)} />
      <SideChatPane input={queuedEditInput(sideTarget, sidePrompt)} />
    </>,
  );

  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  // A menu that is not a composer popup keeps the key: the browser's save dialog stays shut
  // and neither draft moves.
  await screen.getByRole("button", { name: "Side chat actions" }).click();
  await expect.element(page.getByRole("menu")).toBeVisible();
  const menu = page.getByRole("menu").element();
  const menuEvent = new KeyboardEvent("keydown", {
    key: "s",
    ...mod,
    bubbles: true,
    cancelable: true,
  });
  await act(() => {
    menu.dispatchEvent(menuEvent);
  });
  expect(menuEvent.defaultPrevented).toBe(true);
  expect(usePromptStashStore.getState().entries).toEqual([]);
  expect(sidePrompt.current).toBe("Side chat snippet");
  await userEvent.keyboard("{Escape}");

  await screen.getByRole("combobox", { name: /^Code language:/ }).click();
  await expect.element(page.getByPlaceholder("Search languages")).toBeVisible();
  const search = page.getByPlaceholder("Search languages").element() as HTMLElement;
  search.focus();
  await expect.element(search).toHaveFocus();
  const event = new KeyboardEvent("keydown", { key: "s", ...mod, bubbles: true, cancelable: true });
  await act(() => {
    search.dispatchEvent(event);
  });

  await vi.waitFor(() => {
    expect(event.defaultPrevented).toBe(true);
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Side chat snippet",
    ]);
  });
  expect(mainPrompt.current).toBe("Main draft");
  expect(sidePrompt.current).toBe("");
});

function queuedEditInput(
  target: ReturnType<typeof DraftId.make>,
  promptRef: { current: string },
  editingQueuedMessage?: StashInput["editingQueuedMessage"],
): StashInput {
  const environmentId = EnvironmentId.make("stash-env");
  return {
    composerDraftTarget: target,
    promptRef,
    readAttachmentDraft: () => ({ images: [], files: [] }),
    readTerminalContexts: () => [],
    routeThreadRef: { environmentId, threadId: ThreadId.make("stash-queued-thread") },
    projectSelectionRequired: false,
    pendingUserInputs: [],
    activePendingProgress: null,
    prompt: promptRef.current,
    composerMenuOpen: false,
    isComposerCollapsedMobile: false,
    composerPreviewAnnotations: [],
    composerReviewComments: [],
    composerThreadContexts: [],
    attachmentTargetKey: target,
    isComposerDraftTargetOpen: () => true,
    composerEditorRef: { current: null },
    isRevertingCheckpoint: () => false,
    pendingThreadImportsRef: { current: new Map() },
    setComposerCursor: vi.fn(),
    setComposerTrigger: vi.fn(),
    importContextRecords: () => new Map(),
    expandMobileComposer: vi.fn(),
    ...(editingQueuedMessage ? { editingQueuedMessage } : {}),
  };
}

function pressStashShortcut() {
  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  window.dispatchEvent(
    new KeyboardEvent("keydown", { key: "s", ...mod, bubbles: true, cancelable: true }),
  );
}

it("moves an edited queued message to the stash and ends the edit", async () => {
  const target = DraftId.make("stash-queued-edit");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const promptRef = { current: "Queued follow-up, edited" };
  const onMovedToStash = vi.fn(async (move: QueuedMessageStashMove) => {
    move.clearComposer();
    return true;
  });
  await using _screen = await render(
    <Harness
      input={queuedEditInput(target, promptRef, { canMoveToStash: true, onMovedToStash })}
    />,
  );

  await act(pressStashShortcut);

  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Queued follow-up, edited",
    ]);
  });
  await vi.waitFor(() => expect(promptRef.current).toBe(""));
  expect(onMovedToStash).toHaveBeenCalledTimes(1);
});

it("leaves the thread on screen alone when a queued edit's cancel settles after switching", async () => {
  const target = DraftId.make("stash-queued-edit-switched");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  useComposerDraftStore.getState().setPrompt(target, "Queued follow-up, edited");
  const promptRef = { current: "Queued follow-up, edited" };
  let targetOpen = true;
  const onMovedToStash = vi.fn(async (move: QueuedMessageStashMove) => {
    targetOpen = false;
    promptRef.current = "Another thread's draft";
    move.clearComposer();
    return true;
  });
  await using _screen = await render(
    <Harness
      input={{
        ...queuedEditInput(target, promptRef, { canMoveToStash: true, onMovedToStash }),
        isComposerDraftTargetOpen: () => targetOpen,
      }}
    />,
  );

  await act(pressStashShortcut);

  await vi.waitFor(() => expect(onMovedToStash).toHaveBeenCalledTimes(1));
  expect(promptRef.current).toBe("Another thread's draft");
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.prompt ?? "").toBe("");
});

it("leaves an edited queued message alone when the stash cannot hold all of it", async () => {
  const target = DraftId.make("stash-queued-edit-attachments");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const promptRef = { current: "Queued follow-up with a screenshot" };
  const onMovedToStash = vi.fn(async (move: QueuedMessageStashMove) => {
    move.clearComposer();
    return true;
  });
  await using _screen = await render(
    <Harness
      input={queuedEditInput(target, promptRef, { canMoveToStash: false, onMovedToStash })}
    />,
  );

  await act(pressStashShortcut);

  expect(usePromptStashStore.getState().entries).toEqual([]);
  expect(onMovedToStash).not.toHaveBeenCalled();
  expect(promptRef.current).toBe("Queued follow-up with a screenshot");
});

it("leaves an edited queued message queued when the stash is full", async () => {
  const target = DraftId.make("stash-queued-edit-full");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  for (let index = 0; index < MAX_STASH_ENTRIES; index++) {
    usePromptStashStore.getState().stashEntry({
      id: `full-${index}`,
      createdAt: "2026-01-01T00:00:00.000Z",
      prompt: `Stashed ${index}`,
      attachments: [],
      droppedImageNames: [],
      unreadableImageNames: [],
      pendingImageCount: 0,
    });
  }
  const promptRef = { current: "Queued follow-up, edited" };
  const onMovedToStash = vi.fn(async () => true);
  await using _screen = await render(
    <Harness
      input={queuedEditInput(target, promptRef, { canMoveToStash: true, onMovedToStash })}
    />,
  );

  await act(pressStashShortcut);

  expect(onMovedToStash).not.toHaveBeenCalled();
  expect(promptRef.current).toBe("Queued follow-up, edited");
});

it("stashes a prompt with a PDF and brings the file back after a reload", async () => {
  const target = DraftId.make("stash-pdf");
  const store = useComposerDraftStore.getState();
  using _draft = {
    [Symbol.dispose]: () => store.clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const pdf = {
    type: "file" as const,
    id: "stash-pdf-report",
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 9,
    file: new File(["%PDF-1.4\n"], "report.pdf", { type: "application/pdf" }),
  };
  store.setPrompt(target, "Summarise this");
  store.addFiles(target, [pdf], { appendReference: true });
  const promptRef = { current: store.getComposerDraft(target)!.prompt };
  const input: StashInput = {
    ...queuedEditInput(target, promptRef),
    readAttachmentDraft: () => store.getComposerDraft(target) ?? { images: [], files: [] },
  };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={input} />
    </ToastProvider>,
  );

  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.files)).toEqual([
      [{ id: pdf.id, name: "report.pdf", mimeType: "application/pdf", sizeBytes: 9 }],
    ]);
  });
  expect(store.getComposerDraft(target)?.files ?? []).toEqual([]);
  const entryId = usePromptStashStore.getState().entries[0]!.id;

  writePromptStashStorageForTest(localStorage.getItem(PROMPT_STASH_STORAGE_KEY)!);
  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  const draft = store.getComposerDraft(target)!;
  expect(draft.files.map(({ id, name, mimeType }) => ({ id, name, mimeType }))).toEqual([
    { id: pdf.id, name: "report.pdf", mimeType: "application/pdf" },
  ]);
  expect(await draft.files[0]!.file!.text()).toBe("%PDF-1.4\n");
  expect(collectInlineContextIds(draft.prompt)).toEqual([`file_${pdf.id}`]);
  await vi.waitFor(async () => {
    expect((await stashFiles.read(entryId)).size).toBe(0);
  });
});

function attachedFile(id: string, name: string, type: string, text: string) {
  return {
    type: "file" as const,
    id,
    name,
    mimeType: type,
    sizeBytes: text.length,
    file: new File([text], name, { type }),
  } satisfies ComposerFileAttachment;
}

function fileDraftInput(target: ReturnType<typeof DraftId.make>, promptRef: { current: string }) {
  const store = useComposerDraftStore.getState();
  return {
    ...queuedEditInput(target, promptRef),
    readAttachmentDraft: () => store.getComposerDraft(target) ?? { images: [], files: [] },
  } satisfies StashInput;
}

function heldSave(file: File) {
  const read = file.arrayBuffer.bind(file);
  const held = Promise.withResolvers<void>();
  Object.defineProperty(file, "arrayBuffer", {
    value: async () => {
      await held.promise;
      return read();
    },
  });
  return { saving: vi.spyOn(stashFiles, "save"), release: held.resolve };
}

const typedAfterStashCases = [
  { moves: "stays on the thread", switches: [] },
  { moves: "switches to another thread", switches: ["b"] },
  { moves: "switches away and back", switches: ["b", "a"] },
] as const;

it.each(typedAfterStashCases)(
  "stashes the draft as it was at Mod+S when the user $moves and types while its files save",
  async ({ switches }) => {
    const threadA = DraftId.make("stash-typed-after-a");
    const threadB = DraftId.make("stash-typed-after-b");
    const store = useComposerDraftStore.getState();
    using _drafts = {
      [Symbol.dispose]: () => {
        store.clearComposerContent(threadA);
        store.clearComposerContent(threadB);
      },
    };
    using _stash = {
      [Symbol.dispose]: () => {
        writePromptStashStorageForTest("");
        removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
      },
    };
    const report = attachedFile("typed-report", "report.pdf", "application/pdf", "%PDF");
    store.setPrompt(threadA, "Summarise");
    store.addFiles(threadA, [report], { appendReference: true });
    store.setPrompt(threadB, "Thread B's own draft");
    const promptRef = { current: store.getComposerDraft(threadA)!.prompt };
    let openTarget: string = threadA;
    const inputFor = (target: typeof threadA) => ({
      ...fileDraftInput(target, promptRef),
      isComposerDraftTargetOpen: (key: string) => key === openTarget,
    });
    await using screen = await render(<Harness input={inputFor(threadA)} />);
    const { saving, release } = heldSave(report.file);
    using _saving = saving;

    await act(pressStashShortcut);
    await vi.waitFor(() => expect(saving).toHaveBeenCalledTimes(1));
    for (const thread of switches) {
      const target = thread === "a" ? threadA : threadB;
      openTarget = target;
      promptRef.current = store.getComposerDraft(target)?.prompt ?? "";
      await screen.rerender(<Harness input={inputFor(target)} />);
    }
    store.setPrompt(threadA, "Typed after stashing");
    if (openTarget === threadA) promptRef.current = "Typed after stashing";
    release();
    await saving.mock.results[0]!.value;

    const entries = usePromptStashStore.getState().entries;
    expect(entries.map(({ files }) => files?.map(({ name }) => name))).toEqual([["report.pdf"]]);
    expect(entries[0]!.prompt).toMatch(/^Summarise /);
    expect(await (await stashFiles.read(entries[0]!.id)).get("typed-report")!.text()).toBe("%PDF");
    expect(store.getComposerDraft(threadA)?.prompt).toBe("Typed after stashing");
    expect(store.getComposerDraft(threadA)?.files ?? []).toEqual([]);
    expect(store.getComposerDraft(threadB)?.prompt).toBe("Thread B's own draft");
    expect(promptRef.current).toBe(
      openTarget === threadA ? "Typed after stashing" : "Thread B's own draft",
    );
  },
);

it("stashes the draft, not the answer, when a question appears while its files save", async () => {
  const target = DraftId.make("stash-question-while-saving");
  const store = useComposerDraftStore.getState();
  using _draft = {
    [Symbol.dispose]: () => store.clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const report = attachedFile("question-report", "report.pdf", "application/pdf", "%PDF");
  store.setPrompt(target, "Summarise");
  store.addFiles(target, [report], { appendReference: true });
  const promptRef = { current: store.getComposerDraft(target)!.prompt };
  const input = fileDraftInput(target, promptRef);
  await using screen = await render(<Harness input={input} />);
  const { saving, release } = heldSave(report.file);
  using _saving = saving;

  await act(pressStashShortcut);
  await vi.waitFor(() => expect(saving).toHaveBeenCalledTimes(1));
  promptRef.current = "Strict";
  await screen.rerender(
    <Harness
      input={{
        ...input,
        pendingUserInputs: [
          {
            requestId: RuntimeRequestId.make("request-stash-while-saving"),
            createdAt: "2026-01-01T00:00:00.000Z",
            questions: [
              {
                id: "scope",
                header: "Scope",
                question: "Which file should change?",
                options: [{ label: "Strict", description: "Strict schema" }],
                multiSelect: false,
              },
            ],
            responseCapability: "live",
            dismissible: false,
          },
        ],
      }}
    />,
  );
  release();
  await saving.mock.results[0]!.value;

  const entries = usePromptStashStore.getState().entries;
  expect(entries.map(({ prompt }) => prompt.startsWith("Summarise "))).toEqual([true]);
  expect(await (await stashFiles.read(entries[0]!.id)).get("question-report")!.text()).toBe("%PDF");
  expect(promptRef.current).toBe("Strict");
});

it("keeps stashed files for this session when browser storage refuses them", async () => {
  const target = DraftId.make("stash-files-refused");
  const store = useComposerDraftStore.getState();
  using _draft = {
    [Symbol.dispose]: () => store.clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  store.setPrompt(target, "Summarise");
  store.addFiles(
    target,
    [attachedFile("refused-report", "report.pdf", "application/pdf", "%PDF")],
    {
      appendReference: true,
    },
  );
  const promptRef = { current: store.getComposerDraft(target)!.prompt };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={fileDraftInput(target, promptRef)} />
    </ToastProvider>,
  );
  using _put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(() => {
    throw new DOMException("Quota exceeded", "QuotaExceededError");
  });

  await act(pressStashShortcut);

  await expect.element(page.getByText("Stashed files were not saved")).toBeInTheDocument();
  expect(store.getComposerDraft(target)?.files ?? []).toEqual([]);
  await act(() => {
    screen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  const [restored] = store.getComposerDraft(target)!.files;
  expect(await restored!.file!.text()).toBe("%PDF");
});

it("restores a prompt whose files are still saving, and writes nothing for them afterwards", async () => {
  const target = DraftId.make("stash-restore-while-saving-files");
  const store = useComposerDraftStore.getState();
  using _draft = {
    [Symbol.dispose]: () => store.clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const report = attachedFile("saving-report", "report.pdf", "application/pdf", "%PDF");
  store.setPrompt(target, "Summarise");
  store.addFiles(target, [report], { appendReference: true });
  const promptRef = { current: store.getComposerDraft(target)!.prompt };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={fileDraftInput(target, promptRef)} />
    </ToastProvider>,
  );
  const { saving, release } = heldSave(report.file);
  using _saving = saving;

  await act(pressStashShortcut);
  await vi.waitFor(() => expect(saving).toHaveBeenCalledTimes(1));
  const entryId = saving.mock.calls[0]![0];
  await act(() => {
    screen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  const [restored] = store.getComposerDraft(target)!.files;
  expect(await restored!.file!.text()).toBe("%PDF");

  release();
  await saving.mock.results[0]!.value;
  expect((await stashFiles.read(entryId)).size).toBe(0);
});

const leaveStashCases = [
  {
    leaves: "is deleted while browser storage refuses the update",
    leave: (screen: { container: HTMLElement }) => {
      using _setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
        throw new DOMException("Quota exceeded", "QuotaExceededError");
      });
      screen.container.querySelector("button")!.click();
    },
  },
  {
    leaves: "is taken by another tab",
    leave: () => {
      localStorage.setItem(
        PROMPT_STASH_STORAGE_KEY,
        JSON.stringify({ version: 2, state: { entries: [] } }),
      );
      window.dispatchEvent(new StorageEvent("storage", { key: PROMPT_STASH_STORAGE_KEY }));
    },
  },
];

it.each(leaveStashCases)(
  "lets go of files storage refused once their prompt $leaves",
  async ({ leave }) => {
    const target = DraftId.make("stash-release-unsaved");
    const store = useComposerDraftStore.getState();
    using _draft = {
      [Symbol.dispose]: () => store.clearComposerContent(target),
    };
    using _stash = {
      [Symbol.dispose]: () => {
        writePromptStashStorageForTest("");
        removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
      },
    };
    store.setPrompt(target, "Summarise");
    store.addFiles(
      target,
      [attachedFile("unsaved-report", "report.pdf", "application/pdf", "%PDF")],
      { appendReference: true },
    );
    await using screen = await render(
      <DeleteHarness
        input={fileDraftInput(target, { current: store.getComposerDraft(target)!.prompt })}
      />,
    );
    using saving = vi.spyOn(stashFiles, "save");
    using _put = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(() => {
      throw new DOMException("Quota exceeded", "QuotaExceededError");
    });
    await act(pressStashShortcut);
    await expect(saving.mock.results[0]!.value).rejects.toThrow("Quota exceeded");
    const entryId = saving.mock.calls[0]![0];
    expect((await stashFiles.read(entryId)).size).toBe(1);

    await act(() => leave(screen));

    expect(usePromptStashStore.getState().entries).toEqual([]);
    expect((await stashFiles.read(entryId)).size).toBe(0);
  },
);

it("restores a stashed file whose saved bytes are gone as a file to attach again", async () => {
  const target = DraftId.make("stash-missing-bytes");
  const store = useComposerDraftStore.getState();
  using _draft = {
    [Symbol.dispose]: () => store.clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const lost = { id: "lost-report", name: "report.pdf", mimeType: "application/pdf", sizeBytes: 4 };
  usePromptStashStore.getState().stashEntry({
    id: "stash-with-lost-file",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: `Summarise ${formatInlineContextReference(
      fileContextReference({ ...lost, type: "file", file: null }),
    )} please`,
    attachments: [],
    files: [lost],
    droppedImageNames: [],
  });
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={fileDraftInput(target, { current: "" })} />
    </ToastProvider>,
  );

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  await expect
    .element(
      page.getByText(
        "report.pdf could not be read back from this browser's storage. Attach the file again.",
      ),
    )
    .toBeInTheDocument();
  const draft = store.getComposerDraft(target)!;
  expect(draft.files.map(({ id, file }) => ({ id, file }))).toEqual([
    { id: "lost-report", file: null },
  ]);
  expect(collectInlineContextIds(draft.prompt)).toEqual(["file_lost-report"]);
});

it("discards an entry's saved files when it is deleted", async () => {
  const target = DraftId.make("stash-delete-files");
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const report = attachedFile("deleted-report", "report.pdf", "application/pdf", "%PDF");
  await stashFiles.save("stash-deleted", [{ id: report.id, file: report.file }]);
  usePromptStashStore.getState().stashEntry({
    id: "stash-deleted",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Summarise",
    attachments: [],
    files: [{ id: report.id, name: report.name, mimeType: report.mimeType, sizeBytes: 4 }],
    droppedImageNames: [],
  });
  await using screen = await render(
    <DeleteHarness input={fileDraftInput(target, { current: "" })} />,
  );

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  expect(usePromptStashStore.getState().entries).toEqual([]);
  await vi.waitFor(async () => {
    expect((await stashFiles.read("stash-deleted")).size).toBe(0);
  });
});

it("discards the saved files when a queued message stays queued", async () => {
  const target = DraftId.make("stash-unstash-files");
  const store = useComposerDraftStore.getState();
  using _draft = {
    [Symbol.dispose]: () => store.clearComposerContent(target),
  };
  store.addFiles(
    target,
    [attachedFile("unstashed-report", "report.pdf", "application/pdf", "%PDF")],
    {
      appendReference: true,
    },
  );
  const promptRef = { current: store.getComposerDraft(target)!.prompt };
  const onMovedToStash = vi.fn(async (move: QueuedMessageStashMove) => {
    move.unstash();
    return false;
  });
  await using _screen = await render(
    <Harness
      input={{
        ...fileDraftInput(target, promptRef),
        editingQueuedMessage: { canMoveToStash: true, onMovedToStash },
      }}
    />,
  );
  using saving = vi.spyOn(stashFiles, "save");

  await act(pressStashShortcut);

  await vi.waitFor(() => expect(onMovedToStash).toHaveBeenCalledTimes(1));
  expect(usePromptStashStore.getState().entries).toEqual([]);
  expect(store.getComposerDraft(target)!.files.map(({ id }) => id)).toEqual(["unstashed-report"]);
  const entryId = saving.mock.calls[0]![0];
  await vi.waitFor(async () => {
    expect((await stashFiles.read(entryId)).size).toBe(0);
  });
});

it("restores a stashed code fragment with its first-line indentation", async () => {
  const target = DraftId.make("stash-leading-indent");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const original = '    if ready:\n        print("go")';
  const promptRef = { current: original };
  await using _screen = await render(<Harness input={queuedEditInput(target, promptRef)} />);

  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([original]);
  });
  expect(promptRef.current).toBe("");

  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  expect(promptRef.current).toBe(original);
});

function DeleteHarness({ input }: { input: StashInput }) {
  const { deleteStashEntryStable, stashQueue } = useComposerStash(input);
  return (
    <button type="button" onClick={() => deleteStashEntryStable(stashQueue[0]!)}>
      Delete
    </button>
  );
}

function RestoreHarness({ input }: { input: StashInput }) {
  const { restoreStashEntryStable, stashQueue } = useComposerStash(input);
  return (
    <button type="button" onClick={() => void restoreStashEntryStable(stashQueue[0]!)}>
      Restore
    </button>
  );
}

it("keeps a stashed prompt in the stash and preserves the thread draft while a question is open", async () => {
  const target = DraftId.make("stash-restore-during-question");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  useComposerDraftStore.getState().setPrompt(target, "Unsent draft before question");
  usePromptStashStore.getState().stashEntry({
    id: "stash-plain-during-question",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Follow up after the question",
    attachments: [],
    droppedImageNames: [],
  });
  const promptRef = { current: "" };
  const input: StashInput = {
    ...queuedEditInput(target, promptRef),
    pendingUserInputs: [
      {
        requestId: RuntimeRequestId.make("request-stash-question"),
        createdAt: "2026-01-01T00:00:00.000Z",
        questions: [
          {
            id: "scope",
            header: "Scope",
            question: "Which file should change?",
            options: [{ label: "Strict", description: "Strict schema" }],
            multiSelect: false,
          },
        ],
        responseCapability: "live",
        dismissible: false,
      },
    ],
  };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={input} />
    </ToastProvider>,
  );

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  await vi.waitFor(() => {
    expect(document.body.textContent).toContain(
      "Restore this prompt after the agent's question is answered.",
    );
  });
  expect(usePromptStashStore.getState().entries.map((stashed) => stashed.prompt)).toEqual([
    "Follow up after the question",
  ]);
  expect(useComposerDraftStore.getState().getComposerDraft(target)?.prompt).toBe(
    "Unsent draft before question",
  );
  expect(promptRef.current).toBe("");
});

it("keeps a stashed prompt in the stash until its images finish saving", async () => {
  const target = DraftId.make("stash-restore-while-saving");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const [screenshot] = hydrateImagesFromPersisted([
    {
      id: "stashed-screenshot",
      name: "screenshot.png",
      mimeType: "image/png",
      sizeBytes: 68,
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    },
  ]);
  const read = FileReader.prototype.readAsDataURL;
  const held = Promise.withResolvers<() => void>();
  FileReader.prototype.readAsDataURL = function (blob) {
    FileReader.prototype.readAsDataURL = read;
    held.resolve(() => read.call(this, blob));
  };
  using _reader = {
    [Symbol.dispose]: () => {
      FileReader.prototype.readAsDataURL = read;
    },
  };
  const promptRef = { current: "Look at this screenshot" };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness
        input={{
          ...queuedEditInput(target, promptRef),
          readAttachmentDraft: () => ({ images: [screenshot!], files: [] }),
        }}
      />
    </ToastProvider>,
  );

  await act(pressStashShortcut);
  const finishReading = await held.promise;
  expect(promptRef.current).toBe("");

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  expect(usePromptStashStore.getState().entries.map((stashed) => stashed.prompt)).toEqual([
    "Look at this screenshot",
  ]);
  expect(promptRef.current).toBe("");
  await vi.waitFor(() => {
    expect(document.body.textContent).toContain("Restore this prompt once its images are saved.");
  });

  finishReading();
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries[0]?.attachments.map((image) => image.id)).toEqual(
      ["stashed-screenshot"],
    );
  });
  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  expect(promptRef.current).toBe("Look at this screenshot");
  expect(
    useComposerDraftStore
      .getState()
      .getComposerDraft(target)
      ?.images.map((image) => image.id),
  ).toEqual(["stashed-screenshot"]);
});

it("leaves the stash and focus alone on Mod+S while a dialog or context menu is open", async () => {
  const target = DraftId.make("stash-open-layers");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  using _contextMenu = { [Symbol.dispose]: () => dismissContextMenu(false) };
  usePromptStashStore.getState().stashEntry({
    id: "stash-existing",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Saved prompt",
    attachments: [],
    droppedImageNames: [],
  });
  const promptRef = { current: "" };
  const input = queuedEditInput(target, promptRef);

  await using screen = await render(
    <>
      <div data-testid="composer" tabIndex={-1} />
      <Harness input={input} />
      <div role="dialog" data-slot="dialog-popup" data-open="">
        <input aria-label="Name" />
      </div>
    </>,
  );

  const frames: FrameRequestCallback[] = [];
  using _frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation((callback) => {
    frames.push(callback);
    return 0;
  });

  const dispatchModS = async (el: EventTarget) => {
    const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
    const event = new KeyboardEvent("keydown", {
      key: "s",
      ...mod,
      bubbles: true,
      cancelable: true,
    });
    await act(() => {
      el.dispatchEvent(event);
    });
    await act(() => {
      while (frames.length > 0) {
        for (const frame of frames.splice(0)) frame(0);
      }
    });
    return event;
  };

  const composerEl = screen.container.querySelector<HTMLElement>('[data-testid="composer"]')!;
  input.composerEditorRef.current = {
    focusAtEnd: () => composerEl.focus(),
  } as unknown as NonNullable<StashInput["composerEditorRef"]["current"]>;

  const dialogInput = screen.container.querySelector("input")!;
  dialogInput.focus();
  await expect.element(dialogInput).toHaveFocus();

  const restoreEvent = await dispatchModS(dialogInput);
  await expect.element(dialogInput).toHaveFocus();
  await vi.waitFor(() => {
    expect(restoreEvent.defaultPrevented).toBe(true);
    expect(promptRef.current).toBe("");
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Saved prompt",
    ]);
  });

  promptRef.current = "Draft in composer";
  const stashInDialogEvent = await dispatchModS(dialogInput);
  await expect.element(dialogInput).toHaveFocus();
  await vi.waitFor(() => {
    expect(stashInDialogEvent.defaultPrevented).toBe(true);
    expect(promptRef.current).toBe("Draft in composer");
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Saved prompt",
    ]);
  });

  await screen.rerender(
    <>
      <div data-testid="composer" tabIndex={-1} />
      <Harness input={input} />
      <div role="dialog" data-slot="sheet-popup" data-open="" />
    </>,
  );
  const sheetEvent = await dispatchModS(window);
  await vi.waitFor(() => {
    expect(sheetEvent.defaultPrevented).toBe(true);
    expect(promptRef.current).toBe("Draft in composer");
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Saved prompt",
    ]);
  });

  await screen.rerender(
    <>
      <div data-testid="composer" tabIndex={-1} />
      <Harness input={input} />
      <div role="dialog" data-slot="sidebar" data-mobile="true" data-open="" />
    </>,
  );
  const mobileSidebarEvent = await dispatchModS(window);
  await vi.waitFor(() => {
    expect(mobileSidebarEvent.defaultPrevented).toBe(true);
    expect(promptRef.current).toBe("Draft in composer");
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Saved prompt",
    ]);
  });

  await screen.rerender(
    <>
      <div data-testid="composer" tabIndex={-1} />
      <Harness input={input} />
      <div role="dialog" data-slot="dialog-popup" data-closed="" />
      <div role="dialog" data-slot="sidebar" data-mobile="true" data-closed="" />
      <div role="dialog" data-slot="sheet-popup" data-closed="">
        <div role="dialog" aria-label="Browser dialog" />
      </div>
      <div role="dialog" data-theme-editor-panel="" />
      <div role="dialog" aria-modal="false" />
    </>,
  );
  const menuPromise = showContextMenuFallback([{ id: "pin", label: "Pin" }]);
  const menuEl = await vi.waitFor(() => {
    const el = document.querySelector<HTMLElement>('[data-context-menu="true"]');
    expect(el).not.toBeNull();
    expect(el?.contains(document.activeElement)).toBe(true);
    return el!;
  });
  const menuEvent = await dispatchModS(menuEl);
  await vi.waitFor(() => {
    expect(menuEvent.defaultPrevented).toBe(true);
    expect(promptRef.current).toBe("Draft in composer");
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Saved prompt",
    ]);
  });

  dismissContextMenu(false);
  await expect(menuPromise).resolves.toBeNull();
  await vi.waitFor(() => {
    expect(document.querySelector('[data-context-menu="true"]')).toBeNull();
  });
  const stashEvent = await dispatchModS(window);
  await vi.waitFor(() => {
    expect(stashEvent.defaultPrevented).toBe(true);
    expect(promptRef.current).toBe("");
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Draft in composer",
      "Saved prompt",
    ]);
  });
});

it("leaves the composer draft alone on Mod+S while a file editor outside the composer has focus", async () => {
  const target = DraftId.make("stash-outside-editor");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const promptRef = { current: "Draft in composer" };
  await using screen = await render(<Harness input={queuedEditInput(target, promptRef)} />);
  // The file editor is a contenteditable inside a shadow root, so its key events target the host.
  const host = document.createElement("diffs-container");
  const editor = document.createElement("div");
  editor.contentEditable = "true";
  host.attachShadow({ mode: "open" }).append(editor);
  screen.container.append(host);
  editor.focus();

  const mod = isMacPlatform(navigator.platform) ? { metaKey: true } : { ctrlKey: true };
  const event = new KeyboardEvent("keydown", {
    key: "s",
    ...mod,
    bubbles: true,
    cancelable: true,
    composed: true,
  });
  await act(() => {
    editor.dispatchEvent(event);
  });
  expect(event.defaultPrevented).toBe(true);

  promptRef.current = "Draft stashed from the composer";
  await act(pressStashShortcut);
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries.map((entry) => entry.prompt)).toEqual([
      "Draft stashed from the composer",
    ]);
  });
});

const fileCases = [
  { state: "attached", reattach: false },
  { state: "waiting to be reattached", reattach: true },
];

it.each(fileCases)("leaves no dead chip when the file is $state", async ({ reattach }) => {
  const target = DraftId.make("stash-restore-duplicate-file");
  using _draft = {
    [Symbol.dispose]: () => useComposerDraftStore.getState().clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const held = {
    type: "file" as const,
    id: "held-report",
    name: "report.pdf",
    mimeType: "application/pdf",
    sizeBytes: 4,
    file: reattach ? null : new File(["%PDF"], "report.pdf", { type: "application/pdf" }),
  };
  useComposerDraftStore.getState().addFiles(target, [held], { appendReference: true });
  usePromptStashStore.getState().stashEntry({
    id: "stash-with-duplicate-file",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: `Summarise ${formatInlineContextReference(
      fileContextReference({ ...held, id: "stashed-report", file: null }),
    )} please`,
    attachments: [],
    files: [
      {
        id: "stashed-report",
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 4,
      },
    ],
    droppedImageNames: [],
  });
  const promptRef = { current: useComposerDraftStore.getState().getComposerDraft(target)!.prompt };
  const input: StashInput = {
    ...queuedEditInput(target, promptRef),
    readAttachmentDraft: () => ({
      images: [],
      files: useComposerDraftStore.getState().getComposerDraft(target)!.files,
    }),
  };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={input} />
    </ToastProvider>,
  );

  await act(() => {
    screen.container.querySelector("button")!.click();
  });

  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  const draft = useComposerDraftStore.getState().getComposerDraft(target)!;
  const chipIds = collectInlineContextIds(draft.prompt);
  const fileIds = new Set(draft.files.map((file) => `file_${file.id}`));
  expect(chipIds.filter((id) => !fileIds.has(id))).toEqual([]);
});

const attachmentLimitCases = [
  { state: "attached images", preparing: 0, staleRefs: false },
  {
    state: "a just-finished paste the composer has yet to see and one still preparing",
    preparing: 1,
    staleRefs: true,
  },
];

it.each(attachmentLimitCases)(
  "restores the prompt without a broken image chip when $state fill the attachment limit",
  async ({ preparing, staleRefs }) => {
    const target = DraftId.make("stash-restore-overflow-image");
    const store = useComposerDraftStore.getState();
    using _draft = {
      [Symbol.dispose]: () => store.clearComposerContent(target),
    };
    using _stash = {
      [Symbol.dispose]: () => {
        writePromptStashStorageForTest("");
        removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
      },
    };
    const image = {
      id: "stashed-screenshot",
      name: "screenshot.png",
      mimeType: "image/png",
      sizeBytes: 68,
      dataUrl:
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    };
    store.addImages(
      target,
      hydrateImagesFromPersisted(
        Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - preparing }, (_, index) => ({
          ...image,
          id: `held-image-${index}`,
          name: `held-image-${index}.png`,
        })),
      ),
    );
    const preparingIds = new Set(
      Array.from({ length: preparing }, (_, index) => `pasted-${index}`),
    );
    addPreparingComposerImages(
      target,
      [...preparingIds].map((id) => ({
        id,
        name: `${id}.png`,
        file: new File(["png"], `${id}.png`, { type: "image/png" }),
        hidden: false,
      })),
    );
    using _preparing = {
      [Symbol.dispose]: () => removePreparingComposerImages(target, preparingIds),
    };
    usePromptStashStore.getState().stashEntry({
      id: "stash-with-overflow-image",
      createdAt: "2026-01-01T00:00:00.000Z",
      prompt: `Review ${formatInlineContextReference({
        kind: "image",
        contextId: `image_${image.id}`,
        label: image.name,
      })} please`,
      attachments: [image],
      droppedImageNames: [],
    });
    const input: StashInput = {
      ...queuedEditInput(target, { current: "" }),
      readAttachmentDraft: () => {
        const draft = store.getComposerDraft(target)!;
        return staleRefs ? { ...draft, images: draft.images.slice(0, -1) } : draft;
      },
    };
    await using screen = await render(
      <ToastProvider timeout={0}>
        <RestoreHarness input={input} />
      </ToastProvider>,
    );

    await act(() => {
      screen.container.querySelector("button")!.click();
    });
    await vi.waitFor(() => {
      expect(usePromptStashStore.getState().entries).toEqual([]);
    });
    const draft = store.getComposerDraft(target)!;
    expect(draft.images).toHaveLength(PROVIDER_SEND_TURN_MAX_ATTACHMENTS - preparing);
    expect(collectInlineContextIds(draft.prompt)).toEqual([]);
    expect(draft.prompt).toBe("Review please");
  },
);

it("restores a unique stashed image after a duplicate one at the attachment limit", async () => {
  const target = DraftId.make("stash-restore-duplicate-image-at-limit");
  const store = useComposerDraftStore.getState();
  using _draft = {
    [Symbol.dispose]: () => store.clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  const image = {
    id: "stashed-screenshot",
    name: "screenshot.png",
    mimeType: "image/png",
    sizeBytes: 68,
    dataUrl:
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  };
  const heldCount = PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 2;
  store.addImages(
    target,
    hydrateImagesFromPersisted(
      Array.from({ length: heldCount }, (_, index) => ({
        ...image,
        id: `held-image-${index}`,
        name: `held-image-${index}.png`,
      })),
    ),
  );
  const images = [
    image,
    { ...image, id: "duplicate-screenshot" },
    { ...image, id: "another-screenshot", name: "another.png" },
  ];
  usePromptStashStore.getState().stashEntry({
    id: "stash-with-duplicate-image",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: `Review ${images
      .map((attachment) =>
        formatInlineContextReference({
          kind: "image",
          contextId: `image_${attachment.id}`,
          label: attachment.name,
        }),
      )
      .join(" ")} please`,
    attachments: images,
    droppedImageNames: [],
  });
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={queuedEditInput(target, { current: "" })} />
    </ToastProvider>,
  );

  await act(() => {
    screen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  const draft = store.getComposerDraft(target)!;
  expect(draft.images.slice(heldCount).map(({ id }) => id)).toEqual([
    "stashed-screenshot",
    "another-screenshot",
  ]);
  expect(collectInlineContextIds(draft.prompt)).toEqual([
    "image_stashed-screenshot",
    "image_another-screenshot",
  ]);
});

it("leaves a preparing image its attachment slot when restoring a stashed file", async () => {
  const target = DraftId.make("stash-restore-file-beside-preparing-image");
  const store = useComposerDraftStore.getState();
  using _draft = {
    [Symbol.dispose]: () => store.clearComposerContent(target),
  };
  using _stash = {
    [Symbol.dispose]: () => {
      writePromptStashStorageForTest("");
      removeLocalStorageItem(PROMPT_STASH_STORAGE_KEY);
    },
  };
  store.addImages(
    target,
    hydrateImagesFromPersisted(
      Array.from({ length: PROVIDER_SEND_TURN_MAX_ATTACHMENTS - 1 }, (_, index) => ({
        id: `held-image-${index}`,
        name: `held-image-${index}.png`,
        mimeType: "image/png",
        sizeBytes: 68,
        dataUrl:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
      })),
    ),
  );
  addPreparingComposerImages(target, [
    {
      id: "pasted",
      name: "shot.png",
      file: new File(["png"], "shot.png", { type: "image/png" }),
      hidden: false,
    },
  ]);
  using _preparing = {
    [Symbol.dispose]: () => removePreparingComposerImages(target, new Set(["pasted"])),
  };
  usePromptStashStore.getState().stashEntry({
    id: "stash-with-file",
    createdAt: "2026-01-01T00:00:00.000Z",
    prompt: "Summarise",
    attachments: [],
    files: [
      {
        id: "stashed-report",
        name: "report.pdf",
        mimeType: "application/pdf",
        sizeBytes: 4,
      },
    ],
    droppedImageNames: [],
  });
  const input: StashInput = {
    ...queuedEditInput(target, { current: "" }),
    readAttachmentDraft: () => store.getComposerDraft(target)!,
  };
  await using screen = await render(
    <ToastProvider timeout={0}>
      <RestoreHarness input={input} />
    </ToastProvider>,
  );

  await act(() => {
    screen.container.querySelector("button")!.click();
  });
  await vi.waitFor(() => {
    expect(usePromptStashStore.getState().entries).toEqual([]);
  });
  expect(store.getComposerDraft(target)!.files).toEqual([]);
});
