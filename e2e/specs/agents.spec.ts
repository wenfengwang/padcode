import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();

test.use({ baseURL: stack.webUrl });

async function createThread(
  request: APIRequestContext,
  agentId: string,
  metadata: Record<string, string>,
): Promise<string> {
  const response = await request.post(`${stack.paddockUrl}/v1/agents/${agentId}/sessions`, {
    headers: { authorization: `Bearer ${credential}` },
    data: { metadata },
  });
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { session: { id: string } }).session.id;
}

async function listedAgents(page: Page) {
  const response = await page.request.get(`${stack.apiUrl}/paddock/agents`);
  expect(response.status()).toBe(200);
  return ((await response.json()) as { data: { id: string; metadata: Record<string, unknown> }[] })
    .data;
}

test("adds, renames, sets a secret for and deletes an agent from settings", async ({
  page,
  request,
}) => {
  test.setTimeout(300_000);
  const run = NodeCrypto.randomUUID().slice(0, 8);
  const name = `rb-f9b-${run}`;
  const renamed = `rb-f9b-renamed-${run}`;
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL((url) => url.href.startsWith(stack.webUrl));

  await page.goto("/settings/connections");
  const settings = page.getByRole("region", { name: "Settings content", exact: true });
  const newServer = settings.getByRole("button", { name: "New server", exact: true });
  const serverName = settings.getByLabel("Server name", { exact: true });
  const renameServer = settings.getByRole("button", { name: "Rename server", exact: true });
  await newServer.click();
  await serverName.fill(name);
  await settings.getByRole("button", { name: "Create server", exact: true }).click();
  await expect(renameServer).toBeVisible({ timeout: 120_000 });
  const agentId = (await listedAgents(page)).find((agent) => agent.metadata.name === name)?.id;
  expect(agentId).toBeDefined();
  try {
    await expect(settings.getByText(name, { exact: true }).first()).toBeVisible();
    await renameServer.click();
    await serverName.fill(renamed);
    await settings.getByRole("button", { name: "Save name", exact: true }).click();
    await expect(renameServer).toBeVisible({ timeout: 30_000 });
    await settings.getByRole("button", { name: "Servers", exact: true }).click();
    const renamedCard = settings.getByRole("button", { name: renamed, exact: true });
    await expect(renamedCard).toBeVisible({ timeout: 30_000 });
    expect((await listedAgents(page)).find((agent) => agent.id === agentId)?.metadata.name).toBe(
      renamed,
    );

    await page.goto("/settings/secrets");
    const secrets = page.locator("section", {
      has: page.getByRole("heading", { name: renamed, exact: true }),
    });
    await secrets.getByRole("button", { name: "Add secret" }).click();
    await page.getByLabel("Name", { exact: true }).fill("RB_F9B_TOKEN");
    await page.getByLabel("Value").fill(`value-${run}`);
    await page.getByLabel("Hosts (optional)").fill("api.example.com");
    await page.getByRole("button", { name: "Save secret" }).click();
    await expect(secrets.getByText("RB_F9B_TOKEN", { exact: true })).toBeVisible({
      timeout: 30_000,
    });
    await expect(secrets.getByText("api.example.com", { exact: true })).toBeVisible();
    const stored = await page.request.get(`${stack.apiUrl}/paddock/agents/${agentId}/secrets`);
    expect(await stored.text()).not.toContain(`value-${run}`);

    const live = `F9b live ${run}`;
    const archived = `F9b archived ${run}`;
    await createThread(request, agentId!, { title: live });
    await createThread(request, agentId!, { title: archived, archived: "true" });
    await page.goto("/");
    const sidebar = page.getByRole("navigation", { name: "Sessions" });
    await expect(sidebar.getByText(live, { exact: true })).toBeVisible({ timeout: 60_000 });
    await expect(sidebar.getByText(renamed, { exact: true }).first()).toBeVisible();

    await page.goto("/settings/archived");
    const archivedSection = page.locator("section", {
      has: page.getByRole("heading", { name: renamed, exact: true }),
    });
    await expect(archivedSection.getByText(archived, { exact: true })).toBeVisible({
      timeout: 60_000,
    });

    await page.goto("/settings/connections");
    await renamedCard.click();
    const deleteServer = settings.getByRole("button", { name: "Delete server", exact: true });
    await deleteServer.click();
    await expect(settings.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
    await expect(settings.getByText(renamed, { exact: true }).first()).toBeVisible();
    await deleteServer.click();
    await expect(newServer).toBeVisible({ timeout: 60_000 });
    await expect(settings.getByText(renamed, { exact: true })).toHaveCount(0, { timeout: 60_000 });
    expect((await listedAgents(page)).some((agent) => agent.id === agentId)).toBe(false);
  } finally {
    if ((await listedAgents(page)).some((agent) => agent.id === agentId))
      await page.request.delete(`${stack.apiUrl}/paddock/agents/${agentId}`);
  }
});
