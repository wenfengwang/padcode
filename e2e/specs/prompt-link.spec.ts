import * as NodeCrypto from "node:crypto";

import { expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const agentName = "rb-w2a-clone";

test.use({ baseURL: stack.webUrl });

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

test("a prompt link without a repository opens a draft in the agent's workspace", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  await seedAgent(page);
  const prompt = `Summarize the README ${NodeCrypto.randomUUID().slice(0, 8)}`;

  await page.goto(`/new?${new URLSearchParams({ prompt }).toString()}`);
  await expect(page).toHaveURL(/\/draft\//, { timeout: 180_000 });
  await expect(page.locator('[contenteditable="true"]').first()).toContainText(prompt, {
    timeout: 30_000,
  });
  await expect(page.getByText("Could not open the link")).toHaveCount(0);
});
