import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { createPadcodeShares } from "../../packages/client-runtime/src/padcodeShares.ts";
import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-guest-replace";

test.use({ baseURL: stack.webUrl });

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

/** The app's `/shares` client, sending as the signed-in owner. */
function ownerShares(request: APIRequestContext) {
  return createPadcodeShares(async <A>(path: string, init?: RequestInit): Promise<A> => {
    const response = await request.fetch(`${stack.apiUrl}${path}`, {
      method: init?.method ?? "GET",
      headers: (init?.headers as Record<string, string> | undefined) ?? {},
      ...(typeof init?.body === "string" ? { data: init.body } : {}),
    });
    expect(response.ok(), await response.text()).toBe(true);
    return (response.status() === 204 ? undefined : await response.json()) as A;
  });
}

async function joinAsGuest(page: Page, url: string, name: string) {
  await page.goto(url);
  await page.getByLabel("Your name").fill(name);
  await page.getByRole("button", { name: "Join" }).click();
}

test("a thread keeps one read-only guest link: a new one opens as a guest and ends the old one", async ({
  page,
  browser,
  request,
}) => {
  test.setTimeout(480_000);
  const agentId = await signIn(page);
  const started = await request.post(`${stack.paddockUrl}/v1/agents/${agentId}/sessions`, {
    headers: { authorization: `Bearer ${credential}` },
    data: { message: { text: "Reply with exactly the word GUEST-REPLACE-OK and nothing else." } },
  });
  expect(started.ok(), await started.text()).toBe(true);
  const sessionId = ((await started.json()) as { session: { id: string } }).session.id;
  await page.goto(`/${agentId}/${sessionId}`);
  await expect(
    page
      .getByRole("region", { name: "Conversation" })
      .getByText("GUEST-REPLACE-OK", { exact: true })
      .first(),
  ).toBeVisible({ timeout: 180_000 });

  const shares = ownerShares(page.request);
  const first = await shares.replace(sessionId);
  const second = await shares.replace(sessionId);
  expect(second.allowSend).toBe(false);
  expect((await shares.list(sessionId)).map((share) => share.id)).toEqual([second.id]);

  const guestContext = await browser.newContext();
  const guest = await guestContext.newPage();
  await joinAsGuest(guest, second.url, "Reader");
  await expect(guest.getByText("GUEST-REPLACE-OK", { exact: true }).first()).toBeVisible({
    timeout: 60_000,
  });
  await expect(guest.getByText("This link is read only")).toBeVisible();

  const lateContext = await browser.newContext();
  const late = await lateContext.newPage();
  await joinAsGuest(late, first.url, "Late");
  await expect(late.getByRole("alert")).toHaveText("This link has ended or is not valid");
  await lateContext.close();
  await guestContext.close();
});
