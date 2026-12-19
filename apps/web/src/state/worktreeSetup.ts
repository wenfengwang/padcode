import { createWorktreeSetup } from "@t3tools/client-runtime/paddock-worktree-setup";
import * as Hex from "effect/encoding/Hex";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { requestWorktreeSetupApproval } from "../worktreeLayoutApproval";
import { readAgentFile } from "./agentFiles";
import { agentAccessAtom } from "./agents";
import { readPaddockAccount } from "./paddockClient";
import { agentGitExec } from "./vcs";

export const prepareWorktreeSetup = createWorktreeSetup({
  account: readPaddockAccount,
  access: (agent) => appAtomRegistry.get(agentAccessAtom(agent)),
  exec: agentGitExec,
  readFile: readAgentFile,
  digest: async (value) =>
    Hex.encode(
      new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))),
    ),
  load: async (key) => localStorage.getItem(key),
  save: async (key, value) => localStorage.setItem(key, value),
  confirm: requestWorktreeSetupApproval,
  report: (title) => toastManager.add(stackedThreadToast({ type: "error", title })),
  resolve: m,
});
