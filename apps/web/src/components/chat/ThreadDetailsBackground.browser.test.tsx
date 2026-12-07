import "~/index.css";

import { StrictMode } from "react";
import { EnvironmentId, ThreadId, type ScopedThreadRef } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";
import { render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { PopoverCreateHandle } from "../ui/popover";
import { ChatCanvasContext } from "./ChatCanvasContext";
import { resolveChatCanvasLayout } from "./chatCanvasLayout";
import { ThreadDetailsBackground } from "./ThreadDetailsBackground";
import { ThreadDetailsCard } from "./ThreadDetailsCard";
import type { BackgroundProjection } from "./threadDetailsBackground.logic";

const at = (minute: number) =>
  DateTime.makeUnsafe(`2026-12-06T10:${String(minute).padStart(2, "0")}:00.000Z`);

const completedCommands = Array.from({ length: 51 }, (_, index) => ({
  type: "command_execution",
  id: `command-${index}`,
  threadId: "thread",
  runId: null,
  nodeId: null,
  nativeItemRef: null,
  title: `Command ${index + 1}`,
  input: `sleep ${index}`,
  status: "completed",
  exitCode: 0,
  startedAt: null,
  completedAt: at(index),
  updatedAt: at(index),
}));

const projection = {
  subagents: [],
  turnItems: completedCommands,
  providerThreads: [],
} as unknown as BackgroundProjection;

vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadProjection: (() => ({ projection })) as never,
}));

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread"),
};
const container = { width: 1200, height: 800 };
const placement = { x: 908, y: 0, right: 12, width: 280, height: 400 } as const;

function setup() {
  useRightPanelStore.setState({ threadPanelVisibilityByThreadKey: {} });
  const anchor = document.createElement("div");
  document.body.append(anchor);
  return {
    anchor: { current: anchor },
    handle: PopoverCreateHandle(),
    [Symbol.dispose]: () => anchor.remove(),
  };
}

it("keeps the card at full density when Completed expands a long list", async () => {
  using fixture = setup();
  await using _screen = await render(
    <StrictMode>
      <ChatCanvasContext
        value={{
          container,
          lane: { padding: 48, minChatWidth: 640 },
          layout: resolveChatCanvasLayout({ container, preview: null }),
          previewKey: null,
          measureDetailsCard: () => {},
          detailsCardTopInset: 0,
          preferredDetailsCard: placement,
          detailsCardPlacement: placement,
        }}
      >
        <ThreadDetailsCard
          threadRef={threadRef}
          anchor={fixture.anchor}
          handle={fixture.handle}
          contentKey="background"
        >
          {(density) => (
            // As ThreadDetailsPanel does, the host row, Lineage and Background need full density.
            <>
              <p>Open in VS Code</p>
              {density === "full" ? (
                <>
                  <p>code.paddockai.dev</p>
                  <section data-thread-relationships-panel>
                    <h3>Lineage</h3>
                  </section>
                  <ThreadDetailsBackground
                    environmentId={threadRef.environmentId}
                    threadId={threadRef.threadId}
                  />
                </>
              ) : null}
            </>
          )}
        </ThreadDetailsCard>
      </ChatCanvasContext>
    </StrictMode>,
  );
  const card = page.getByRole("region", { name: "Thread details" });
  const completed = page.getByRole("button", { name: /Completed/ });
  await expect.element(card).toHaveAttribute("data-density", "full");

  await completed.click();
  await expect.element(completed).toHaveAttribute("aria-expanded", "true");
  await expect.element(page.getByText("Command 51")).toBeInTheDocument();
  const list = document.querySelector<HTMLElement>("[data-thread-details-background-list]");
  expect(list?.scrollHeight ?? 0).toBeGreaterThan(list?.clientHeight ?? 0);
  await expect.element(card).toHaveAttribute("data-density", "full");
  await expect.element(page.getByText("code.paddockai.dev")).toBeVisible();
  await expect.element(page.getByText("Lineage")).toBeVisible();
  await expect.element(page.getByRole("heading", { name: "Background" })).toBeInTheDocument();

  await completed.click();
  await expect.element(completed).toHaveAttribute("aria-expanded", "false");
  await expect.element(card).toHaveAttribute("data-density", "full");
  await expect.element(page.getByText("code.paddockai.dev")).toBeVisible();
});
