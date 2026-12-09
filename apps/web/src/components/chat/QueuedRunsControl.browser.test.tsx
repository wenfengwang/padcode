import type { InputItem } from "@paddockai/client";
import { createRef, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

vi.mock(import("../../state/entities"), async (importOriginal) => ({
  ...(await importOriginal()),
  useQuietThreadShell: (() => null) as never,
}));

vi.mock(import("../../state/query"), async (importOriginal) => ({
  ...(await importOriginal()),
  useEnvironmentQuery: (() => ({ data: { tasks: [] } })) as never,
}));

import "~/index.css";

import { render } from "../../../test/render";
import { QueuedRunsControl, type QueuedRunsControlHandle } from "./QueuedRunsControl";

function queuedInput(id: string, text: string): InputItem {
  return {
    id,
    threadId: "main",
    turnId: null,
    kind: "input",
    message: { id, text },
    state: "queued",
    queuedDuringTurn: "turn_1",
    steered: false,
    attachments: [],
  } as unknown as InputItem;
}

const baseProps = {
  environmentId: "agt_test" as never,
  threadId: "ses_test" as never,
  queue: [],
  editingRunId: null,
  editBlockedReason: null,
  onEditQueuedRun: () => undefined,
  onCancelEdit: () => undefined,
  timestampFormat: "locale",
  onOpenThread: () => undefined,
  onImageExpand: () => undefined,
} satisfies ComponentProps<typeof QueuedRunsControl>;

it("lists the session's queued inputs in order", async () => {
  await using _screen = await render(
    <QueuedRunsControl
      {...baseProps}
      queue={[queuedInput("msg_1", "first queued"), queuedInput("msg_2", "second queued")]}
    />,
  );
  const items = page.getByRole("listitem");
  await expect.element(items.nth(0).getByText("first queued", { exact: true })).toBeVisible();
  await expect.element(items.nth(1).getByText("second queued", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("region", { name: "2 queued messages" })).toBeVisible();
});

it("keeps Send now, Edit and Remove mounted but disabled for a queued input", async () => {
  await using _screen = await render(
    <QueuedRunsControl {...baseProps} queue={[queuedInput("msg_1", "queued text")]} />,
  );
  await expect.element(page.getByRole("button", { name: "Send now" })).toBeDisabled();
  await expect.element(page.getByRole("button", { name: "Edit queued message" })).toBeDisabled();
});

it("leaves the steer and edit shortcuts to the composer", async () => {
  const ref = createRef<QueuedRunsControlHandle>();
  await using _screen = await render(
    <QueuedRunsControl {...baseProps} ref={ref} queue={[queuedInput("msg_1", "queued text")]} />,
  );
  await expect.element(page.getByText("queued text")).toBeVisible();
  expect(ref.current?.steerNext(false)).toBe(false);
  expect(ref.current?.editLatest(false)).toBe(false);
});

it("renders nothing without queued inputs", async () => {
  await using screen = await render(<QueuedRunsControl {...baseProps} />);
  expect(screen.container.querySelector("[data-thread-queue]")).toBeNull();
});
