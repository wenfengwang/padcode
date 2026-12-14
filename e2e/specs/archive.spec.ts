import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-b2f-archive";

test.use({ baseURL: stack.webUrl });

async function paddock(request: APIRequestContext, path: string, body: unknown): Promise<void> {
  const response = await request.fetch(`${stack.paddockUrl}/v1${path}`, {
    method: "POST",
    headers: { authorization: `Bearer ${credential}` },
    data: body,
  });
  expect(response.ok(), await response.text()).toBe(true);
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

test("lists an archived thread once, under its own project, with the time it was archived", async ({
  page,
  request,
}) => {
  test.setTimeout(240_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const run = NodeCrypto.randomUUID().slice(0, 8);
  const folder = `rb-b2f-alpha-${run}`;
  const rooted = `B2F root ${run}`;
  const nested = `B2F folder ${run}`;
  const legacy = `B2F legacy ${run}`;
  const archivedAt = "2026-01-02T03:04:05.000Z";
  await paddock(request, `/agents/${agentId}/sessions`, {
    cwd: folder,
    metadata: { title: `B2F live ${run}` },
  });
  await paddock(request, `/agents/${agentId}/sessions`, {
    metadata: { title: rooted, archived: archivedAt },
  });
  await paddock(request, `/agents/${agentId}/sessions`, {
    cwd: folder,
    metadata: { title: nested, archived: archivedAt },
  });
  await paddock(request, `/agents/${agentId}/sessions`, {
    metadata: { title: legacy, archived: "true" },
  });

  await page.goto("/settings/archived");
  const rootSection = page.locator("section", {
    has: page.getByRole("heading", { name: agentName, exact: true }),
  });
  const folderSection = page.locator("section", {
    has: page.getByRole("heading", { name: folder, exact: true }),
  });
  await expect(page.getByText(rooted, { exact: true })).toHaveCount(1, { timeout: 60_000 });
  await expect(page.getByText(nested, { exact: true })).toHaveCount(1);
  await expect(page.getByText(legacy, { exact: true })).toHaveCount(1);
  await expect(rootSection.getByText(rooted, { exact: true })).toBeVisible();
  await expect(rootSection.getByText(legacy, { exact: true })).toBeVisible();
  await expect(folderSection.getByText(nested, { exact: true })).toBeVisible();
  const row = rootSection
    .locator("div")
    .filter({ has: page.getByText(rooted, { exact: true }) })
    .filter({ hasText: "Created" })
    .last();
  await expect(row).toContainText("Created");
  const times = /Archived (.+?) · Created (.+)$/.exec(
    (await row.innerText()).split("\n").at(-1) ?? "",
  );
  expect(times?.[1]).toBeTruthy();
  expect(times?.[1]).not.toBe(times?.[2]);
});
