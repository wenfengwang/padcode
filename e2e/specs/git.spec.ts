import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { expect, type Page, test } from "@playwright/test";

import {
  createGitRef,
  type GitExec,
  listGitRefs,
  readGitDiffPreview,
  readGitPush,
  readGitStatus,
  runGitStackedAction,
  switchGitRef,
} from "../../packages/client-runtime/src/paddockGit.ts";
import { readStack } from "./stack.ts";

const stack = readStack();
const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");
const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
const agentName = "rb-f7-git";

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

test("runs git in the agent sandbox through exec", async ({ page }) => {
  test.setTimeout(300_000);
  await page.goto(`${stack.apiUrl}/auth/dev`);
  await expect(page).toHaveURL(new RegExp(`^${stack.webUrl}`));
  const agentId = await seedAgent(page);

  const exec: GitExec = async (request) => {
    const response = await page.request.post(`${stack.paddockUrl}/v1/agents/${agentId}/exec`, {
      headers: { authorization: `Bearer ${credential}`, accept: "application/json" },
      data: request,
      timeout: 120_000,
    });
    expect(response.ok(), await response.text()).toBe(true);
    return await response.json();
  };
  const sh = async (cwd: string, script: string) => {
    const result = await exec({ command: ["sh", "-c", script], cwd });
    expect(result.exitCode, result.stderr).toBe(0);
  };

  const parent = (await exec({ command: ["mktemp", "-d", "rb-f7-git-XXXXXX"] })).stdout.trim();
  const cwd = `${parent}/repo`;
  await sh(
    parent,
    "git init --quiet -b main repo && cd repo && git config user.name 'Padcode E2E' && git config user.email e2e@padcode.invalid && echo one > tracked.txt && git add tracked.txt && git commit --quiet -m initial",
  );

  await sh(cwd, "echo two >> tracked.txt && echo new > added.txt");
  const dirty = await readGitStatus(exec, cwd);
  expect(dirty).toMatchObject({ isRepo: true, refName: "main", hasWorkingTreeChanges: true });
  expect(dirty.workingTree.files.map((file) => file.path)).toEqual(["added.txt", "tracked.txt"]);

  const preview = await readGitDiffPreview(exec, {
    cwd,
    sourceKind: "working-tree",
    file: { path: "added.txt", previousPath: null, sourceKind: "working-tree" },
  });
  expect(preview.sources[0]?.diff).toContain("+new");

  await createGitRef(exec, { cwd, refName: "rb-f7-feature", switchRef: true });
  await sh(
    cwd,
    `git init --quiet --bare ../remote.git && git remote add origin ../remote.git &&
     mkdir -p .git/hooks && printf '#!/bin/sh\\nexit 0\\n' > .git/hooks/pre-push && chmod +x .git/hooks/pre-push`,
  );
  const progress: string[] = [];
  const committed = await runGitStackedAction(
    {
      exec,
      push: async (input) => {
        const response = await page.request.post(
          `${stack.apiUrl}/paddock/agents/${encodeURIComponent(agentId)}/git/push`,
          { data: input, timeout: 120_000 },
        );
        expect(response.status()).toBe(200);
        await readGitPush(
          new Response(await response.text()),
          input.cwd,
          AbortSignal.timeout(120_000),
          (event) => {
            progress.push(event.kind);
          },
        );
      },
    },
    { cwd, action: "commit_push", commitMessage: "E2E commit" },
    {
      started: (phases) => expect(phases).toEqual(["commit", "push"]),
      phase: (phase) => progress.push(phase),
    },
  );
  expect(progress).toEqual(["commit", "push", "hook_started", "hook_finished"]);
  expect(committed.push).toMatchObject({
    status: "pushed",
    upstreamBranch: "origin/rb-f7-feature",
  });
  expect(committed.commit).toMatchObject({ status: "created", subject: "E2E commit" });
  expect(await readGitStatus(exec, cwd)).toMatchObject({
    refName: "rb-f7-feature",
    hasWorkingTreeChanges: false,
  });

  const branchRange = await readGitDiffPreview(exec, { cwd, metadataOnly: true });
  expect(
    branchRange.sources.find((source) => source.kind === "branch-range")?.files?.map((f) => f.path),
  ).toEqual(["added.txt", "tracked.txt"]);

  expect(await switchGitRef(exec, { cwd, refName: "main" })).toEqual({ refName: "main" });
  const refs = await listGitRefs(exec, { cwd });
  expect(refs.refs.map((ref) => [ref.name, ref.current])).toEqual([
    ["main", true],
    ["rb-f7-feature", false],
  ]);

  await exec({ command: ["rm", "-rf", parent] });
});
