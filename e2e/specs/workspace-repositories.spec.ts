import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect, type Page, test } from "@playwright/test";

import { readStack, runDir } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-e2e-workspace-repositories";
const folder = "/home/user/workspace";
const shots = NodePath.join(runDir, "shots", "workspace-repositories");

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

async function exec(request: APIRequestContext, agentId: string, script: string) {
  const response = await request.post(`${stack.paddockUrl}/v1/agents/${agentId}/exec`, {
    headers: { authorization: `Bearer ${credential}` },
    data: { command: ["sh", "-c", script], cwd: folder },
    timeout: 120_000,
  });
  expect(response.ok(), await response.text()).toBe(true);
  const result = (await response.json()) as { exitCode: number; stderr: string };
  expect(result.exitCode, result.stderr).toBe(0);
}

test("lists the repositories found in an agent workspace's folder in its settings", async ({
  page,
  request,
}) => {
  test.setTimeout(300_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);
  const repository = `h10-${NodeCrypto.randomBytes(3).toString("hex")}`;
  await exec(request, agentId, `git init -q ${repository}`);

  await page.goto(`/projects/${encodeURIComponent(`${agentId}:${folder}`)}`);
  const settings = page.getByRole("region", { name: "Settings content" });
  await expect(settings.getByRole("heading", { name: `${repository} Git repository` })).toBeVisible(
    { timeout: 120_000 },
  );
  await expect(settings.getByRole("button", { name: "Add folder" })).toBeDisabled();
  await expect(
    settings.getByRole("button", { name: `Remove ${repository} from the workspace` }),
  ).toHaveCount(0);
  await page.screenshot({ path: NodePath.join(shots, "01-repositories.png") });
});
