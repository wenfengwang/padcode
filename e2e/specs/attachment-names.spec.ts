import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-attachment-names";

// Two different 8x8 PNGs: the composer drops a second paste of the same bytes.
const RED_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGO4o6GBFTEMLQkAe3tLAfuiUfAAAAAASUVORK5CYII=";
const BLUE_PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGPQCLiDFTEMLQkACbdVAfTkR+4AAAAASUVORK5CYII=";

test.use({ baseURL: stack.webUrl });

async function paddock<T>(
  request: APIRequestContext,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
): Promise<T> {
  const response = await request.fetch(`${stack.paddockUrl}/v1${path}`, {
    method,
    headers: { authorization: `Bearer ${credential}` },
    ...(body === undefined ? {} : { data: body }),
  });
  expect(response.ok(), await response.text()).toBe(true);
  return (await response.json()) as T;
}

async function signIn(page: Page): Promise<string> {
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const listed = await page.request.get(`${stack.apiUrl}/paddock/agents`);
  expect(listed.status()).toBe(200);
  const { data } = (await listed.json()) as {
    data: { id: string; metadata: Record<string, unknown> }[];
  };
  const existing = data.find((agent) => agent.metadata.name === agentName);
  if (existing) return existing.id;
  const created = await page.request.post(`${stack.apiUrl}/paddock/agents`, {
    data: { name: agentName },
  });
  expect(created.status()).toBe(200);
  return ((await created.json()) as { id: string }).id;
}

function composer(page: Page) {
  return page.locator('[contenteditable="true"]').first();
}

/** Pastes two clipboard images, both named image.png as browsers name them. */
async function pasteTwoScreenshots(page: Page) {
  await composer(page).evaluate(
    (editor, images) => {
      const data = new DataTransfer();
      for (const base64 of images) {
        const bytes = Uint8Array.from(atob(base64), (char) => char.charCodeAt(0));
        data.items.add(new File([bytes], "image.png", { type: "image/png" }));
      }
      editor.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }),
      );
    },
    [RED_PNG, BLUE_PNG],
  );
}

interface SessionView {
  readonly turns: ReadonlyArray<{
    readonly items: ReadonlyArray<{
      readonly message?: {
        readonly kind: string;
        readonly attachments?: ReadonlyArray<{ readonly name: string }>;
      };
    }>;
  }>;
}

async function sentAttachmentNames(request: APIRequestContext, sessionId: string) {
  const view = await paddock<SessionView>(request, "GET", `/sessions/${sessionId}/view?turns=20`);
  return view.turns.flatMap((turn) =>
    turn.items.flatMap((item) =>
      item.message?.kind === "user.text"
        ? (item.message.attachments ?? []).map((attachment) => attachment.name)
        : [],
    ),
  );
}

test("sends two pasted screenshots named image.png in an existing thread", async ({
  page,
  request,
}) => {
  test.setTimeout(420_000);
  const agentId = await signIn(page);
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    { message: { text: "Reply with exactly the word READY-OK and nothing else." } },
  );
  await page.goto(`/${agentId}/${session.id}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText("READY-OK", { exact: true }).first()).toBeVisible({
    timeout: 180_000,
  });

  const editor = composer(page);
  await editor.click();
  await editor.pressSequentially("List the file names of these images: ");
  await pasteTwoScreenshots(page);
  await expect(page.getByRole("button", { name: /^Remove image\.png/ })).toHaveCount(2, {
    timeout: 30_000,
  });
  await editor.press("End");
  await editor.pressSequentially(" Then reply TWO-IMAGES-OK.");
  await editor.press("Enter");

  await expect
    .poll(() => sentAttachmentNames(request, session.id), { timeout: 60_000 })
    .toEqual(["image.png", "image-2.png"]);
  await expect(page.getByText("Message not sent")).toHaveCount(0);
  await expect(conversation.getByText("TWO-IMAGES-OK").last()).toBeVisible({ timeout: 180_000 });
  await expect(conversation.getByText(/image-2\.png/).first()).toBeVisible();
  await expect(conversation.locator('[data-context-unresolved="true"]')).toHaveCount(0);
});

test("starts a new thread with two picked files of one name", async ({ page, request }) => {
  test.setTimeout(420_000);
  await signIn(page);
  await page.goto("/");
  await expect(page).toHaveURL(/\/draft\//, { timeout: 60_000 });
  await page
    .locator('input[type="file"]')
    .first()
    .setInputFiles([
      { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("first note") },
      { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("second note") },
    ]);
  await expect(page.getByRole("button", { name: /^File attachment, notes\.txt/ })).toHaveCount(2, {
    timeout: 30_000,
  });
  const editor = composer(page);
  await editor.click();
  await editor.press("End");
  await editor.pressSequentially(" Reply with exactly the word TWO-FILES-OK and nothing else.");
  await editor.press("Enter");
  await expect(page).toHaveURL(/\/agt_[^/]+\/ses_/, { timeout: 60_000 });
  const sessionId = /\/(ses_[^/?#]+)/.exec(page.url())![1]!;
  await expect
    .poll(() => sentAttachmentNames(request, sessionId), { timeout: 60_000 })
    .toEqual(["notes.txt", "notes-2.txt"]);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText("TWO-FILES-OK", { exact: true }).first()).toBeVisible({
    timeout: 180_000,
  });
  await expect(conversation.getByText("notes-2.txt").first()).toBeVisible();
  await expect(conversation.locator('[data-context-unresolved="true"]')).toHaveCount(0);
});
