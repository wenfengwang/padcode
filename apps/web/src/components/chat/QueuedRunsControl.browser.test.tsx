import type { InputItem } from "@paddockai/client";
import { paddockMessageMetadata } from "@t3tools/client-runtime/paddock-timeline";
import { OrchestrationMessageContext } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { createRef, type ComponentProps } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const api = vi.hoisted(() => ({
  sendFollowUpNow: vi.fn<(sessionId: string, messageId: string) => Promise<unknown>>(),
  removeFollowUp: vi.fn<(sessionId: string, messageId: string) => Promise<unknown>>(),
}));

vi.mock(import("../../padcodeApi"), async (importOriginal) => ({
  ...(await importOriginal()),
  sendFollowUpNow: api.sendFollowUpNow as never,
  removeFollowUp: api.removeFollowUp as never,
}));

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

const decodeMessageContext = Schema.decodeSync(OrchestrationMessageContext);

function queuedInput(id: string, text: string): InputItem {
  return {
    id,
    threadId: "main",
    turnId: null,
    kind: "input",
    message: { text },
    state: "queued",
    queuedDuringTurn: "turn_1",
    attachments: [],
  } as unknown as InputItem;
}

const baseProps = {
  environmentId: "agt_test" as never,
  threadId: "ses_test" as never,
  queue: [],
  followUps: { sessionId: "ses_test", revision: 0, held: false, messages: [] },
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

function followUp(messageId: string, text: string) {
  return {
    messageId,
    text,
    metadata: {},
    attachments: [],
    createdAt: "2026-12-10T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
    sending: false,
  };
}

const followUps = {
  sessionId: "ses_test",
  revision: 1,
  held: false,
  messages: [followUp("msg_a", "queued on padcode"), followUp("msg_b", "second on padcode")],
};

it("lists Paddock's queued inputs first, then the Padcode follow-ups", async () => {
  await using _screen = await render(
    <QueuedRunsControl
      {...baseProps}
      queue={[queuedInput("msg_1", "in paddock")]}
      followUps={followUps}
    />,
  );
  const items = page.getByRole("listitem");
  await expect.element(items.nth(0).getByText("in paddock", { exact: true })).toBeVisible();
  await expect.element(items.nth(1).getByText("queued on padcode", { exact: true })).toBeVisible();
  await expect.element(items.nth(2).getByText("second on padcode", { exact: true })).toBeVisible();
  await expect.element(items.nth(1).getByRole("button", { name: "Send now" })).toBeEnabled();
  await expect
    .element(items.nth(1).getByRole("button", { name: "Edit queued message" }))
    .toBeEnabled();
});

it("sends a follow-up now and removes one through the Padcode API", async () => {
  api.sendFollowUpNow.mockResolvedValue({ ...followUps, messages: [followUps.messages[1]] });
  api.removeFollowUp.mockResolvedValue({ ...followUps, messages: [] });
  await using _screen = await render(<QueuedRunsControl {...baseProps} followUps={followUps} />);
  await page.getByRole("listitem").nth(0).getByRole("button", { name: "Send now" }).click();
  await vi.waitFor(() => expect(api.sendFollowUpNow).toHaveBeenCalledWith("ses_test", "msg_a"));
  await page
    .getByRole("listitem")
    .nth(1)
    .getByRole("button", { name: "Remove queued message" })
    .click();
  await vi.waitFor(() => expect(api.removeFollowUp).toHaveBeenCalledWith("ses_test", "msg_b"));
});

it("steers the first follow-up and edits the latest from the shortcuts", async () => {
  api.sendFollowUpNow.mockReset();
  api.sendFollowUpNow.mockResolvedValue({ ...followUps, messages: [followUps.messages[1]] });
  const ref = createRef<QueuedRunsControlHandle>();
  const onEditQueuedRun = vi.fn();
  await using _screen = await render(
    <QueuedRunsControl
      {...baseProps}
      ref={ref}
      followUps={followUps}
      onEditQueuedRun={onEditQueuedRun}
    />,
  );
  await expect.element(page.getByText("queued on padcode")).toBeVisible();
  expect(ref.current?.editLatest(false)).toBe(true);
  expect(onEditQueuedRun).toHaveBeenCalledWith(
    expect.objectContaining({ messageId: "msg_b", text: "second on padcode" }),
  );
  expect(ref.current?.steerNext(false)).toBe(true);
  await vi.waitFor(() => expect(api.sendFollowUpNow).toHaveBeenCalledWith("ses_test", "msg_a"));
});

it("shows a queued attachment as the chip it was queued with and edits it as one", async () => {
  const fileChip = decodeMessageContext({
    version: 1,
    records: [
      {
        version: 1,
        contextId: "ctx_scan",
        kind: "file",
        label: "scan.png",
        attachmentId: "local-scan",
        name: "scan.png",
        mimeType: "image/png",
        sizeBytes: 3,
      },
    ],
  });
  const message = {
    ...followUp("msg_c", "see the scan"),
    metadata: paddockMessageMetadata("see the scan", fileChip),
    attachments: [
      { name: "scan.png", mediaType: "image/png", size: 3 },
      { name: "a.png", mediaType: "image/png", size: 3 },
    ],
  };
  const onEditQueuedRun = vi.fn();
  await using _screen = await render(
    <QueuedRunsControl
      {...baseProps}
      followUps={{ ...followUps, messages: [message] }}
      onEditQueuedRun={onEditQueuedRun}
    />,
  );
  await expect.element(page.getByRole("button", { name: "Preview a.png" })).toBeInTheDocument();
  await expect
    .element(page.getByRole("button", { name: "Preview scan.png" }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: "Edit queued message" }).click();
  expect(onEditQueuedRun).toHaveBeenCalledWith(
    expect.objectContaining({
      attachments: [
        expect.objectContaining({ type: "file", name: "scan.png" }),
        expect.objectContaining({ type: "image", name: "a.png" }),
      ],
    }),
  );
});

it("offers to move a queued command to the front only when it carries no attachments", async () => {
  const withFile = {
    ...followUp("msg_c", "/review"),
    attachments: [{ name: "notes.txt", mediaType: "text/plain", size: 3 }],
  };
  await using _screen = await render(
    <QueuedRunsControl
      {...baseProps}
      followUps={{ ...followUps, messages: [followUp("msg_d", "/review"), withFile] }}
    />,
  );
  const items = page.getByRole("listitem");
  await userEvent.hover(items.nth(0).getByRole("button", { name: "Send now" }));
  await expect
    .element(page.getByText("Move this command to the front of the queue", { exact: true }))
    .toBeVisible();
  await userEvent.hover(items.nth(1).getByRole("button", { name: "Send now" }));
  await expect.element(page.getByText("Send into the current turn", { exact: true })).toBeVisible();
});
