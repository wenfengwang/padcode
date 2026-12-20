import * as NodeCrypto from "node:crypto";
import * as NodePath from "node:path";

import { expect, type Page, test } from "@playwright/test";

import { readStack, runDir } from "./stack.ts";

const stack = readStack();
const agentName = "rb-e2e-workspace-settings";
const shots = NodePath.join(runDir, "shots", "workspace-settings");

test.use({ baseURL: stack.webUrl, viewport: { width: 1600, height: 1000 } });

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

test("renames, pins and archives a server folder, and it stays after a reload", async ({
  page,
}) => {
  test.setTimeout(300_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const folder = "/home/user/workspace";
  const name = `Renamed ${NodeCrypto.randomBytes(3).toString("hex")}`;

  await page.goto(`/projects/${encodeURIComponent(`${agentId}:${folder}`)}`);
  const nameInput = page.getByRole("textbox", { name: "Folder name" });
  await expect(nameInput).toBeEnabled({ timeout: 120_000 });
  await expect(page.getByText("This connection cannot change this folder.")).toHaveCount(0);
  await nameInput.fill(name);
  await nameInput.press("Enter");
  const pin = page.getByRole("switch", { name: "Pin folder" });
  await pin.click();
  await expect(pin).toHaveAttribute("aria-checked", "true");
  await page.screenshot({ path: NodePath.join(shots, "01-edited.png") });

  await expect
    .poll(async () => {
      const settings = (await (await page.request.get(`${stack.apiUrl}/settings`)).json()) as {
        workspaces: Record<string, { title?: string; pinnedAt?: string }>;
      };
      return settings.workspaces[`${agentId}:${folder}`];
    })
    .toMatchObject({ title: name, pinnedAt: expect.any(String) });

  await page.reload();
  await expect(page.getByRole("textbox", { name: "Folder name" })).toHaveValue(name, {
    timeout: 120_000,
  });
  await expect(page.getByRole("switch", { name: "Pin folder" })).toHaveAttribute(
    "aria-checked",
    "true",
  );

  await page.goto(`/settings/projects?machine=${agentId}`);
  await page.getByRole("button", { name: /^Folder scope:/ }).click();
  await expect(
    page
      .getByRole("option", { name: new RegExp(name) })
      .or(page.getByRole("menuitemradio", { name: new RegExp(name) }))
      .first(),
  ).toBeVisible({ timeout: 60_000 });
  await page.keyboard.press("Escape");

  await page.goto(`/projects/${encodeURIComponent(`${agentId}:${folder}`)}`);
  await expect(page.getByRole("switch", { name: "Pin folder" })).toBeEnabled({
    timeout: 120_000,
  });
  const settings = page.getByRole("region", { name: "Settings content" });
  await page.getByRole("switch", { name: "Pin folder" }).click();
  await settings.getByRole("button", { name: "Archive", exact: true }).click();
  await expect(settings.getByRole("button", { name: "Unarchive" })).toBeVisible({
    timeout: 30_000,
  });
  await page.screenshot({ path: NodePath.join(shots, "02-archived.png") });
  await settings.getByRole("button", { name: "Unarchive" }).click();
  await expect(settings.getByRole("button", { name: "Archive", exact: true })).toBeVisible({
    timeout: 30_000,
  });
});
