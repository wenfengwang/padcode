import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack, runDir } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const authorization = { authorization: `Bearer ${credential}` };
const agentName = "rb-e2e-project-actions";
const folder = "/home/user/workspace";
const shots = NodePath.join(runDir, "shots", "project-actions");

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

interface SavedSettings {
  readonly workspaces: Record<string, { scripts?: { id: string; name: string }[] }>;
  readonly keybindings: { key: string; command: string }[];
}

async function readSettings(page: Page): Promise<SavedSettings> {
  return (await (await page.request.get(`${stack.apiUrl}/settings`)).json()) as SavedSettings;
}

/** Starts from a workspace without actions and a free shortcut, whatever an earlier run left. */
async function clearActions(page: Page, key: string, shortcut: string) {
  const saved = await readSettings(page);
  const workspaces = await page.request.patch(`${stack.apiUrl}/settings/workspaces`, {
    data: { [key]: { scripts: null } },
  });
  expect(workspaces.ok(), await workspaces.text()).toBe(true);
  const keybindings = await page.request.patch(`${stack.apiUrl}/settings`, {
    data: { keybindings: saved.keybindings.filter((rule) => rule.key !== shortcut) },
  });
  expect(keybindings.ok(), await keybindings.text()).toBe(true);
}

async function createSession(request: APIRequestContext, agentId: string): Promise<string> {
  const response = await request.post(`${stack.paddockUrl}/v1/agents/${agentId}/sessions`, {
    headers: authorization,
    data: {},
  });
  expect(response.ok(), await response.text()).toBe(true);
  return ((await response.json()) as { session: { id: string } }).session.id;
}

async function readFile(request: APIRequestContext, agentId: string, path: string) {
  const response = await request.get(`${stack.paddockUrl}/v1/agents/${agentId}/files/${path}`, {
    headers: authorization,
  });
  return response.ok() ? (await response.text()).trim() : null;
}

test("adds an action to an agent workspace, keeps it after a reload, and runs it by its shortcut", async ({
  page,
  request,
}) => {
  test.setTimeout(300_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const sessionId = await createSession(request, agentId);
  const name = `Marker ${NodeCrypto.randomBytes(3).toString("hex")}`;
  const output = `h07-${sessionId}.txt`;
  const recordKey = `${agentId}:${folder}`;
  await clearActions(page, recordKey, "mod+alt+shift+h");

  await page.goto(`/projects/${encodeURIComponent(`${agentId}:${folder}`)}`);
  const settings = page.getByRole("region", { name: "Settings content" });
  const add = settings.getByRole("button", { name: "Add action" });
  await expect(add).toBeEnabled({ timeout: 120_000 });
  await add.click();
  const dialog = page.getByRole("dialog", { name: "Add Action" });
  await dialog.getByRole("textbox", { name: "Name" }).fill(name);
  await dialog.getByRole("textbox", { name: "Command" }).fill(`echo H07-$((6*7)) > ${output}`);
  await dialog.getByLabel("Keybinding").click();
  await page.keyboard.press("ControlOrMeta+Alt+Shift+KeyH");
  await expect(dialog.getByLabel("Keybinding")).toHaveValue("mod+alt+shift+h");
  await dialog.getByRole("button", { name: "Save action" }).click();
  await expect(dialog).toBeHidden({ timeout: 30_000 });

  const actions = async () => {
    const saved = await readSettings(page);
    const scripts = saved.workspaces[recordKey]?.scripts ?? [];
    return {
      scripts: scripts.map((script) => script.name),
      shortcuts: saved.keybindings
        .filter((rule) => rule.key === "mod+alt+shift+h")
        .map((rule) => scripts.find((script) => rule.command === `script.${script.id}.run`)?.name),
    };
  };
  await expect.poll(actions).toEqual({ scripts: [name], shortcuts: [name] });

  await page.reload();
  await expect(settings.getByText(name, { exact: true })).toBeVisible({ timeout: 120_000 });
  await page.screenshot({ path: NodePath.join(shots, "01-settings.png") });

  await page.goto(`/${agentId}/${sessionId}`);
  await expect(page.getByRole("button", { name: `Run ${name}` })).toBeVisible({
    timeout: 120_000,
  });
  await page.keyboard.press("ControlOrMeta+Alt+Shift+KeyH");
  await expect
    .poll(async () => await readFile(request, agentId, output), { timeout: 120_000 })
    .toBe("H07-42");
  await page.screenshot({ path: NodePath.join(shots, "02-ran.png") });

  await page.getByRole("button", { name: "Script actions" }).click();
  await page.getByRole("menuitem", { name: new RegExp(name) }).hover();
  await page.getByRole("button", { name: `Edit ${name}` }).click();
  const editor = page.getByRole("dialog", { name: "Edit Action" });
  await editor.getByRole("button", { name: "Delete", exact: true }).click();
  await page.getByRole("button", { name: "Delete action" }).click();
  await expect.poll(actions).toEqual({ scripts: [], shortcuts: [] });

  const added = `Added ${NodeCrypto.randomBytes(3).toString("hex")}`;
  await page.getByRole("button", { name: "Add workspace script" }).click();
  const creator = page.getByRole("dialog", { name: "Add Action" });
  await creator.getByRole("textbox", { name: "Name" }).fill(added);
  await creator.getByRole("textbox", { name: "Command" }).fill("true");
  await creator.getByRole("button", { name: "Save action" }).click();
  await expect(page.getByRole("button", { name: `Run ${added}` })).toBeVisible({
    timeout: 30_000,
  });
  await expect.poll(actions).toEqual({ scripts: [added], shortcuts: [] });
});
