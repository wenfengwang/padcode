import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { type APIRequestContext, expect } from "@playwright/test";

import type { GitExec } from "../../packages/client-runtime/src/paddockGit.ts";

export interface Stack {
  readonly webUrl: string;
  readonly apiUrl: string;
  readonly paddockUrl: string;
}

export const runDir = process.env.E2E_RUN_DIR ?? NodePath.join(NodeOS.homedir(), "rb", "e2e-run");

export const readStack = (): Stack =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(runDir, "stack.json"), "utf8")) as Stack;

const keys = process.env.PADDOCK_KEYS ?? NodePath.join(NodeOS.homedir(), "rebuild", "home", "keys");

/** Runs a command in the agent's sandbox. Paddock answers with events: the output, and last the exit. */
export async function runInSandbox(
  request: APIRequestContext,
  agentId: string,
  command: Parameters<GitExec>[0],
): ReturnType<GitExec> {
  const credential = NodeFS.readFileSync(NodePath.join(keys, "local-secret"), "utf8").trim();
  const response = await request.post(`${readStack().paddockUrl}/v1/agents/${agentId}/exec`, {
    headers: { authorization: `Bearer ${credential}` },
    data: command,
    timeout: 180_000,
  });
  const body = await response.text();
  expect(response.ok(), body).toBe(true);
  const output = { stdout: "", stderr: "" };
  for (const frame of body.split("\n\n")) {
    const event = /^event: (.*)$/m.exec(frame)?.[1];
    const data = /^data: (.*)$/m.exec(frame)?.[1];
    if (event === undefined || data === undefined) continue;
    if (event === "stdout" || event === "stderr") {
      output[event] += (JSON.parse(data) as { data: string }).data;
    } else if (event === "exit") {
      return { ...JSON.parse(data), ...output, truncated: false };
    } else {
      throw new Error(`${event}: ${data}`);
    }
  }
  throw new Error(`no exit in ${body}`);
}
