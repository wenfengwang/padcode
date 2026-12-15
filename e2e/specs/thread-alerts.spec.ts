import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack, runDir } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-thread-alerts";
const shots = NodePath.join(runDir, "shots", "thread-alerts");

test.use({ baseURL: stack.webUrl, viewport: { width: 1600, height: 1000 } });

interface PaddockSession {
  readonly id: string;
  readonly summary: {
    readonly running: boolean;
    readonly lastTurn: { readonly state: string } | null;
  };
}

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

async function seedAgent(page: Page): Promise<string> {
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

async function startSession(
  request: APIRequestContext,
  agentId: string,
  title: string,
  text: string,
): Promise<string> {
  const { session } = await paddock<{ session: { id: string } }>(
    request,
    "POST",
    `/agents/${agentId}/sessions`,
    { message: { text }, metadata: { title } },
  );
  return session.id;
}

async function waitIdle(request: APIRequestContext, sessionId: string) {
  await expect
    .poll(
      async () => {
        const session = await paddock<PaddockSession>(request, "GET", `/sessions/${sessionId}`);
        return !session.summary.running && session.summary.lastTurn?.state === "completed";
      },
      { timeout: 240_000, intervals: [1000] },
    )
    .toBe(true);
}

const shot = (page: Page, name: string) =>
  page.screenshot({ path: NodePath.join(shots, `${name}.png`), fullPage: false });

test("an agent thread that finishes in the background raises a toast and is announced", async ({
  page,
  request,
}) => {
  test.setTimeout(600_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const tag = NodeCrypto.randomBytes(3).toString("hex");
  const openTitle = `Alerts open ${tag}`;
  const backgroundTitle = `Alerts background ${tag}`;
  const openId = await startSession(request, agentId, openTitle, "Reply with exactly OPEN-OK");
  const backgroundId = await startSession(
    request,
    agentId,
    backgroundTitle,
    "Reply with exactly FIRST-OK",
  );
  await waitIdle(request, openId);
  await waitIdle(request, backgroundId);

  await page.goto("/settings/general");
  const inApp = page.getByRole("switch", { name: "In-app notifications" });
  await expect(inApp).toBeVisible({ timeout: 60_000 });
  if ((await inApp.getAttribute("aria-checked")) !== "true") await inApp.click();
  await expect(inApp).toHaveAttribute("aria-checked", "true");

  await page.goto(`/${agentId}/${openId}`);
  const conversation = page.getByRole("region", { name: "Conversation" });
  await expect(conversation.getByText("OPEN-OK", { exact: true }).first()).toBeVisible({
    timeout: 120_000,
  });
  await page.bringToFront();

  await paddock(request, "POST", `/sessions/${backgroundId}/messages`, {
    message: { text: "Reply with exactly SECOND-OK" },
  });
  const announcer = page.locator(".sr-only[aria-live=polite]");
  await expect
    .poll(async () => (await announcer.allTextContents()).join("\n"), { timeout: 240_000 })
    .toContain(backgroundTitle);
  await expect(
    page.locator("[data-slot=toast-description]").filter({ hasText: "Finished" }),
  ).toBeVisible({ timeout: 30_000 });
  await expect(
    page.locator("[data-slot=toast-title]").filter({ hasText: backgroundTitle }),
  ).toBeVisible();
  await shot(page, "01-completed-toast");

  await paddock(request, "POST", `/sessions/${backgroundId}/messages`, {
    message: {
      text: "Use the AskUserQuestion tool once to ask me: Which color? Options: Red, Blue. Do nothing else.",
    },
  });
  await expect(
    page.locator("[data-slot=toast-description]").filter({ hasText: "Waiting for your answer" }),
  ).toBeVisible({ timeout: 240_000 });
  await expect(
    page.locator("[data-slot=toast-title]").filter({ hasText: backgroundTitle }).last(),
  ).toBeVisible();
  await shot(page, "02-input-toast");
});
