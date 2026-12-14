import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

export interface Stack {
  readonly webUrl: string;
  readonly apiUrl: string;
  readonly paddockUrl: string;
}

export const runDir = process.env.E2E_RUN_DIR ?? NodePath.join(NodeOS.homedir(), "rb", "e2e-run");

export const readStack = (): Stack =>
  JSON.parse(NodeFS.readFileSync(NodePath.join(runDir, "stack.json"), "utf8")) as Stack;
