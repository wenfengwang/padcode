import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-g1-guest";

test.use({ baseURL: stack.webUrl });

async function startSession(request: APIRequestContext, agentId: string, text: string) {
  const response = await request.post(`${stack.paddockUrl}/v1/agents/${agentId}/sessions`, {
    headers: { authorization: `Bearer ${credential}` },
    data: { message: { text } },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { session: { id: string } }).session.id;
}

async function signIn(page: Page): Promise<string> {
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const listed = await page.request.get(`${stack.apiUrl}/paddock/agents`);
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

async function shareFromThreadMenu(page: Page, allowSend: boolean): Promise<string> {
  await page.getByRole("button", { name: /^Session actions for/ }).click();
  await page.getByRole("menuitem", { name: "Share with guest" }).click();
  const dialog = page.getByRole("dialog", { name: "Share with guest" });
  if (allowSend) await dialog.getByText("Let the guest send messages").click();
  await dialog.getByRole("button", { name: "Create link" }).click();
  const link = dialog.getByRole("textbox", { name: "Guest link" });
  await expect(link).toHaveValue(/\/guest#shr_/);
  const url = await link.inputValue();
  await dialog.getByRole("button", { name: "Done" }).click();
  return url;
}

async function joinAsGuest(page: Page, url: string, name: string) {
  await page.goto(url);
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Join" }).click();
}

test("a signed-out guest reads a shared thread, sends when allowed, and loses access on revoke", async ({
  page,
  browser,
  request,
}) => {
  test.setTimeout(480_000);
  const agentId = await signIn(page);
  const sessionId = await startSession(
    request,
    agentId,
    "Reply with exactly the word GUEST-READY-OK and nothing else.",
  );
  await page.goto(`/${agentId}/${sessionId}`);
  const ownerConversation = page.getByRole("region", { name: "Conversation" });
  await expect(ownerConversation.getByText("GUEST-READY-OK", { exact: true }).first()).toBeVisible({
    timeout: 180_000,
  });

  const readOnlyUrl = await shareFromThreadMenu(page, false);
  const sendUrl = await shareFromThreadMenu(page, true);
  await expect(page.getByText("Guest link active")).toBeVisible();

  const guestContext = await browser.newContext();
  const guest = await guestContext.newPage();
  await joinAsGuest(guest, readOnlyUrl, "Reader");
  const guestConversation = guest.locator("body");
  await expect(guestConversation.getByText("GUEST-READY-OK", { exact: true }).first()).toBeVisible({
    timeout: 60_000,
  });
  await expect(guest.getByText("This link is read only")).toBeVisible();
  await expect(guest.getByRole("textbox", { name: "Message" })).toBeDisabled();

  const senderContext = await browser.newContext();
  const sender = await senderContext.newPage();
  await joinAsGuest(sender, sendUrl, "Sender");
  const senderConversation = sender.locator("body");
  await expect(senderConversation.getByText("GUEST-READY-OK", { exact: true }).first()).toBeVisible(
    { timeout: 60_000 },
  );
  await sender
    .getByRole("textbox", { name: "Message" })
    .fill("Reply with exactly the word GUEST-SEND-OK and nothing else.");
  await sender.getByRole("button", { name: "Send" }).click();
  await expect(senderConversation.getByText("GUEST-SEND-OK", { exact: true }).first()).toBeVisible({
    timeout: 180_000,
  });
  await expect(ownerConversation.getByText("GUEST-SEND-OK", { exact: true }).first()).toBeVisible({
    timeout: 60_000,
  });

  await page.getByRole("button", { name: "Stop sharing" }).click();
  await expect(page.getByText("Guest link active")).toBeHidden();

  for (const url of [readOnlyUrl, sendUrl]) {
    const lateContext = await browser.newContext();
    const late = await lateContext.newPage();
    await joinAsGuest(late, url, "Late");
    await expect(late.getByRole("alert")).toHaveText("This link has ended or is not valid");
    await lateContext.close();
  }
  await guest.reload();
  await expect(guest.getByText("This link has ended or is not valid")).toBeVisible({
    timeout: 30_000,
  });
  await guestContext.close();
  await senderContext.close();
});
