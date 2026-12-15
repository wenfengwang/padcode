import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-usage";

test.use({ baseURL: stack.webUrl });

interface AgentUsage {
  readonly requests: number;
  readonly models: ReadonlyArray<{ readonly model: string; readonly requests: number }>;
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

test("shows an agent's real token usage on the usage page", async ({ page, request }) => {
  test.setTimeout(420_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  await paddock(request, "POST", `/agents/${agentId}/sessions`, {
    message: { text: "Reply with exactly the word USAGE-OK and nothing else." },
  });

  let model = "";
  await expect
    .poll(
      async () => {
        const usage = await paddock<AgentUsage>(request, "GET", `/agents/${agentId}/usage`);
        model = usage.models.find((entry) => entry.requests > 0)?.model ?? "";
        return usage.requests;
      },
      { timeout: 240_000, intervals: [5_000] },
    )
    .toBeGreaterThan(0);

  const usageReads: number[] = [];
  page.on("response", (response) => {
    if (/\/v1\/agents\/[^/]+\/usage/.test(response.url())) usageReads.push(response.status());
  });
  await page.goto("/usage");
  await expect(
    page.getByRole("group", { name: "Usage metric" }).getByRole("button", { name: "Cost" }),
  ).toHaveAttribute("aria-pressed", "true", { timeout: 60_000 });
  await expect(page.getByRole("button", { name: "Refresh usage" }).first()).toBeVisible();
  await page.getByRole("group", { name: "Usage metric" }).getByText("Tokens").click();
  await page.getByRole("group", { name: "Usage period" }).getByText("7 days").click();

  await expect(page.getByText(model, { exact: true }).first()).toBeVisible({ timeout: 60_000 });
  await expect(page.getByText(/403|forbidden|usage:read/i)).toHaveCount(0);
  expect(usageReads.length).toBeGreaterThan(0);
  expect(usageReads.every((status) => status === 200)).toBe(true);
  await expect(page.getByText("1 session", { exact: true }).first()).toBeVisible();

  await page.getByRole("group", { name: "Usage metric" }).getByText("Cost").click();
  const modelRow = page
    .getByRole("row")
    .filter({ has: page.getByRole("button", { name: model, exact: true }) });
  const modelCost = modelRow.getByRole("cell").nth(2);
  await expect(modelCost).toHaveText(/^\$\d/, { timeout: 30_000 });
  const listCost = await modelCost.innerText();

  const ownPrice = String(NodeCrypto.randomInt(1000, 10_000));
  await page.getByRole("button", { name: "All environments" }).first().click();
  await page.getByRole("menuitem", { name: "Model prices" }).click();
  await page.getByRole("button", { name: "Add model price" }).click();
  await page.getByLabel("New model ID").fill(model);
  await page.getByLabel(`Input price for ${model}`).fill(ownPrice);
  await page.getByLabel(`Output price for ${model}`).fill(ownPrice);
  await page.getByRole("button", { name: "Save changes" }).click();
  await expect(page.getByText("Saved", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(modelCost).not.toHaveText(listCost);
  await expect(modelCost).toHaveText(/^\$\d/);
});
