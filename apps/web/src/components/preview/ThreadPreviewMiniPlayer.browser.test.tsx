import "~/index.css";

import { RegistryContext } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useState } from "react";
import { expect, it } from "vite-plus/test";

import { render } from "../../../test/render";
import {
  browserMiniPlayerSource,
  selectThreadPreviewMiniPlayer,
  usePreviewMiniPlayerStore,
} from "../../previewMiniPlayerStore";
import { applyPreviewServerSnapshot, resetPreviewStateForTests } from "../../previewStateStore";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { ChatCanvas } from "../chat/ChatCanvas";
import { ComposerCommandMenuLayer } from "../chat/ComposerCommandMenuLayer";
import { createChatCanvasStore } from "../chat/canvasStore";
import { ThreadPreviewMiniPlayer, useThreadPreviewCanvasSource } from "./ThreadPreviewMiniPlayer";

const threadRef = scopeThreadRef("env-1" as EnvironmentId, ThreadId.make("thread-1"));

function Harness() {
  const [store] = useState(createChatCanvasStore);
  const miniPlayer = usePreviewMiniPlayerStore((state) =>
    selectThreadPreviewMiniPlayer(state.byThreadKey, threadRef),
  );
  const preview = useThreadPreviewCanvasSource(threadRef, miniPlayer);
  return (
    <ChatCanvas
      store={store}
      rightPanelOpen={false}
      threadRef={threadRef}
      preview={preview}
      composerOverlayElement={null}
    >
      {miniPlayer ? (
        <ThreadPreviewMiniPlayer threadRef={threadRef} miniPlayer={miniPlayer} />
      ) : null}
    </ChatCanvas>
  );
}

it("paints the composer suggestion menu over the floating player", async () => {
  using _store = {
    [Symbol.dispose]: () => {
      usePreviewMiniPlayerStore.getState().removeThread(threadRef);
      resetPreviewStateForTests();
    },
  };
  applyPreviewServerSnapshot(threadRef, {
    threadId: threadRef.threadId,
    tabId: "tab_a",
    navStatus: { _tag: "Loading", url: "http://localhost:5173/", title: "" },
    canGoBack: false,
    canGoForward: false,
    updatedAt: "2026-01-01T00:00:00.000Z",
    runtime: "desktop",
  });
  usePreviewMiniPlayerStore.getState().open(threadRef, browserMiniPlayerSource("tab_a"));
  const container = document.createElement("div");
  container.style.cssText = "display:flex;height:100vh";
  const composer = document.createElement("div");
  composer.dataset.chatComposerForm = "true";
  composer.style.cssText =
    "position:fixed;left:0;right:0;bottom:0;height:80px;--chat-composer-drawer-inset:0rem";
  document.body.append(composer);
  using _composer = { [Symbol.dispose]: () => composer.remove() };
  await using screen = await render(
    <RegistryContext.Provider value={appAtomRegistry}>
      <Harness />
      <ComposerCommandMenuLayer anchor={composer}>
        <div data-testid="menu" style={{ height: 600 }} />
      </ComposerCommandMenuLayer>
    </RegistryContext.Provider>,
    { container },
  );
  const player = screen.container.querySelector<HTMLElement>("[data-preview-mini-player]")!;
  const menu = document.querySelector<HTMLElement>("[data-testid=menu]")!;
  const a = player.getBoundingClientRect();
  const b = menu.getBoundingClientRect();
  const x = (Math.max(a.left, b.left) + Math.min(a.right, b.right)) / 2;
  const y = (Math.max(a.top, b.top) + Math.min(a.bottom, b.bottom)) / 2;
  expect(x).toBeLessThan(Math.min(a.right, b.right));
  expect(menu.contains(document.elementFromPoint(x, y))).toBe(true);
});
