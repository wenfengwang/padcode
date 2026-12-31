import {
  paddockMessageMetadata,
  type PaddockQueuedInput,
} from "@t3tools/client-runtime/paddock-timeline";
import { ComposerContextId, OrchestrationMessageContext } from "@t3tools/contracts";
import { formatComposerContextReference } from "@t3tools/shared/composerContextReferences";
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

const assets = vi.hoisted(() => ({ resources: [] as unknown[] }));
const IMAGE_URL = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

vi.mock(import("../../assets/assetUrls"), async (importOriginal) => {
  const actual = await importOriginal();
  return {
    ...actual,
    useAssetUrls: ((_environmentId, resources) => {
      assets.resources = [...resources];
      return resources.map(() => IMAGE_URL);
    }) as typeof actual.useAssetUrls,
  };
});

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

function queuedInput(
  id: string,
  text: string,
  options: {
    readonly metadata?: Record<string, unknown>;
    readonly attachments?: ReadonlyArray<{ readonly name: string; readonly mediaType: string }>;
    readonly actor?: { readonly kind: "user"; readonly id: string; readonly name: string | null };
    readonly delivery?: PaddockQueuedInput["delivery"];
  } = {},
): PaddockQueuedInput {
  const at = { occurredAt: "2026-12-09T10:00:00.000Z", recordedAt: "2026-12-09T10:00:00.000Z" };
  const attachments = (options.attachments ?? []).map((attachment) => ({
    ...attachment,
    path: `/tmp/${attachment.name}`,
    size: 3,
    sha256: "0",
  }));
  return {
    input: {
      id,
      threadId: "main",
      turnId: null,
      at,
      position: "9",
      actor: options.actor ?? { kind: "user", id: "usr_1", name: null },
      message: {
        id,
        kind: "user.text",
        text,
        attachments,
        replyTo: null,
        metadata: options.metadata ?? {},
      },
      state: "queued",
      queuedDuringTurn: "turn_1",
    },
    delivery: options.delivery ?? "next_turn",
  };
}

const baseProps = {
  environmentId: "agt_test" as never,
  threadId: "ses_test" as never,
  queue: [],
  followUps: { sessionId: "ses_test", revision: 0, held: false, messages: [] },
  sessionSummary: undefined,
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

// Paddock has no send-now, and a message it holds never changes (paddock#566; spec 264 appendix A #16).
it("labels a steer waiting to be read and says why its Send now, Edit and Remove do nothing", async () => {
  api.sendFollowUpNow.mockReset();
  api.removeFollowUp.mockReset();
  await using _screen = await render(
    <QueuedRunsControl
      {...baseProps}
      queue={[queuedInput("msg_1", "steered text", { delivery: "steer" })]}
      followUps={followUps}
    />,
  );
  const steer = page.getByRole("listitem", { name: "Queued message 1 of 3, waiting to be read" });
  await expect.element(steer.getByText("Steer · waiting to be read")).toBeVisible();
  const sendNow = steer.getByRole("button", { name: "Send now" });
  const edit = steer.getByRole("button", { name: "Edit queued message" });
  const remove = steer.getByRole("button", { name: "Remove queued message" });
  for (const button of [sendNow, edit, remove]) await expect.element(button).toBeDisabled();

  await userEvent.hover(sendNow.element().parentElement!);
  await expect
    .element(
      page.getByText(
        "Already sent into the current turn. The agent reads it after the running command finishes.",
      ),
    )
    .toBeVisible();
  await userEvent.hover(remove.element().parentElement!);
  await expect
    .element(page.getByText("Already sent, so it can't be edited or removed."))
    .toBeVisible();
  for (const button of [sendNow, remove]) {
    (button.element() as HTMLButtonElement).click();
  }
  expect(api.sendFollowUpNow).not.toHaveBeenCalled();
  expect(api.removeFollowUp).not.toHaveBeenCalled();

  const followUp = page.getByRole("listitem", { name: "Queued message 2 of 3, not sent" });
  await expect.element(followUp.getByText("Steer · waiting to be read")).not.toBeInTheDocument();
  await expect.element(followUp.getByRole("button", { name: "Send now" })).toBeEnabled();
  await expect
    .element(followUp.getByRole("button", { name: "Remove queued message" }))
    .toBeEnabled();
});

it("says an input Paddock holds for the next turn waits for that turn, with no steer label", async () => {
  await using _screen = await render(
    <QueuedRunsControl {...baseProps} queue={[queuedInput("msg_1", "next turn text")]} />,
  );
  const item = page.getByRole("listitem", { name: "Queued message 1 of 1, not sent" });
  await expect.element(item.getByText("next turn text", { exact: true })).toBeVisible();
  await expect.element(item.getByText("Steer · waiting to be read")).not.toBeInTheDocument();
  await userEvent.hover(item.getByRole("button", { name: "Send now" }).element().parentElement!);
  await expect
    .element(page.getByText("Already sent. The agent reads it when its next turn starts."))
    .toBeVisible();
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

it("explains the wait only on the first Padcode follow-up, not on a steer", async () => {
  const ui = (running: boolean, queued: number, held = false) => (
    <QueuedRunsControl
      {...baseProps}
      queue={[queuedInput("msg_1", "Steered message", { delivery: "steer" })]}
      followUps={{ ...followUps, held }}
      sessionSummary={{ running, queued }}
    />
  );
  await using screen = await render(ui(true, 1));
  const items = page.getByRole("listitem");
  await expect.element(items.nth(1).getByText("queued on padcode")).toBeVisible();
  expect(items.nth(1).element().textContent).toContain("Waiting for the current turn to finish");
  expect(items.nth(0).element().textContent).not.toContain("Waiting for");
  expect(items.nth(2).element().textContent).not.toContain("Waiting for");
  await screen.rerender(ui(false, 1));
  expect(items.nth(1).element().textContent).toContain("Waiting for earlier input to be processed");
  await screen.rerender(ui(true, 1, true));
  expect(items.nth(1).element().textContent).toContain("Queue paused");
  expect(screen.container.textContent).not.toContain("Waiting for");
  await screen.rerender(ui(false, 0));
  expect(screen.container.textContent).not.toMatch(/Queue paused|Waiting for/);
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

it("shows a queued input's images through the attachment resolver, with no words when it had none", async () => {
  await using _screen = await render(
    <QueuedRunsControl
      {...baseProps}
      queue={[
        queuedInput("msg_img", "", { attachments: [{ name: "shot.png", mediaType: "image/png" }] }),
      ]}
    />,
  );
  const preview = page.getByRole("button", { name: "Preview shot.png" });
  await expect.element(preview).toBeEnabled();
  await expect
    .element(preview.getByRole("img", { name: "shot.png" }))
    .toHaveAttribute("src", IMAGE_URL);
  expect(assets.resources).toEqual([
    {
      _tag: "attachment",
      attachmentId: "msg_img-0",
      threadId: "ses_test",
      fileName: "shot.png",
      mimeType: "image/png",
    },
  ]);
  await expect.element(page.getByText("Queued message", { exact: true })).not.toBeInTheDocument();
});

it("keeps a queued input's text beside its images and reads its image chip as the label", async () => {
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
  const written = `look at ${formatComposerContextReference({
    kind: "image",
    contextId: ComposerContextId.make("ctx_shot"),
    label: "shot.png",
  })}`;
  await using _screen = await render(
    <QueuedRunsControl
      {...baseProps}
      queue={[
        queuedInput("msg_chip", written, {
          metadata: paddockMessageMetadata(written, context),
          attachments: [
            { name: "shot.png", mediaType: "image/png" },
            { name: "b.png", mediaType: "image/png" },
          ],
        }),
      ]}
    />,
  );
  await expect.element(page.getByText("look at shot.png", { exact: true })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "Preview shot.png" })).toBeEnabled();
  await expect.element(page.getByRole("button", { name: "Preview b.png" })).toBeEnabled();
  await expect.element(page.getByText("unavailable")).not.toBeInTheDocument();
});

it("names the guest who wrote a queued input", async () => {
  await using _screen = await render(
    <QueuedRunsControl
      {...baseProps}
      queue={[
        queuedInput("msg_guest", "hello from a guest", {
          actor: { kind: "user", id: "guest_0123abcd", name: "Ada" },
        }),
      ]}
    />,
  );
  await expect.element(page.getByText("hello from a guest", { exact: true })).toBeVisible();
  await expect.element(page.getByText("Ada (guest)", { exact: true })).toBeVisible();
});
