import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

import type { ConfirmDialogRequest, TextInputDialogRequest } from "../components/ui/Dialog.types";

const harness = vi.hoisted(() => ({
  createAgent: vi.fn(async (_name: string) => ({ id: "agt_fresh" })),
  renameAgent: vi.fn(async (_agentId: string, _name: string) => ({})),
  deleteAgent: vi.fn(async (_agentId: string) => {}),
  refreshAgents: vi.fn(),
  confirms: [] as ConfirmDialogRequest[],
  prompts: [] as TextInputDialogRequest[],
  alerts: [] as unknown[][],
}));

vi.mock("../components/ui/Dialog", () => ({
  confirm: (request: ConfirmDialogRequest) => harness.confirms.push(request),
  prompt: (request: TextInputDialogRequest) => harness.prompts.push(request),
  alert: (...args: unknown[]) => harness.alerts.push(args),
}));
vi.mock("../padcodeApi", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../padcodeApi")>()),
  createAgent: harness.createAgent,
  renameAgent: harness.renameAgent,
  deleteAgent: harness.deleteAgent,
}));
vi.mock("./atom-registry", () => ({
  appAtomRegistry: { get: () => ({ displayName: "Agent one", agent: { role: "owner" } }) },
}));
vi.mock("./agents", async () => {
  const { createAgentCommands } = await import("@t3tools/client-runtime/agents/commands");
  const { toPadcodeApiError } = await import("../padcodeApi");
  return {
    agentCommands: createAgentCommands({
      api: {
        createAgent: harness.createAgent,
        renameAgent: harness.renameAgent,
        deleteAgent: harness.deleteAgent,
        upgradeAgent: vi.fn(),
      },
      toError: toPadcodeApiError,
      isGone: (error) => error.status === 404,
      directory: {
        agentEntryAtom: () => null as never,
        refreshAgentDirectory: harness.refreshAgents,
      },
    }),
  };
});

import { PadcodeApiError } from "../padcodeApi";
import { confirmDeleteAgent, promptNewAgent, renameAgentTo } from "./agentCommands";

const agentId = EnvironmentId.make("agt_one");

beforeEach(() => {
  vi.clearAllMocks();
  harness.confirms.length = 0;
  harness.prompts.length = 0;
  harness.alerts.length = 0;
});

it("renames an agent through the Padcode API, and only when the name changed", async () => {
  expect(AsyncResult.isSuccess(await renameAgentTo(agentId, "Agent two"))).toBe(true);
  expect(harness.renameAgent).toHaveBeenCalledWith(agentId, "Agent two");
  expect(harness.refreshAgents).toHaveBeenCalledOnce();

  expect(AsyncResult.isSuccess(await renameAgentTo(agentId, " Agent one "))).toBe(true);
  expect(AsyncResult.isSuccess(await renameAgentTo(agentId, ""))).toBe(true);
  expect(harness.renameAgent).toHaveBeenCalledOnce();

  harness.renameAgent.mockRejectedValueOnce(
    new PadcodeApiError({ status: 400, code: "invalid_name", message: "Name is too long" }),
  );
  const refused = await renameAgentTo(agentId, "x".repeat(65));
  if (!AsyncResult.isFailure(refused)) throw new Error("expected the rename to fail");
  expect(Cause.squash(refused.cause)).toMatchObject({ message: "Name is too long" });
  expect(harness.refreshAgents).toHaveBeenCalledOnce();
});

it("deletes an agent only after a confirmation that names what is deleted", async () => {
  const onDeleted = vi.fn();
  confirmDeleteAgent(agentId, "Agent one", onDeleted);
  expect(harness.confirms).toHaveLength(1);
  const confirmation = harness.confirms[0]!;
  expect(confirmation).toMatchObject({
    title: "Delete Agent one?",
    message: "The server, its files and all its sessions will be deleted. This cannot be undone.",
    confirmText: "Delete server",
    destructive: true,
  });
  expect(harness.deleteAgent).not.toHaveBeenCalled();

  confirmation.onConfirm();
  await vi.waitFor(() => expect(harness.refreshAgents).toHaveBeenCalledOnce());
  expect(harness.deleteAgent).toHaveBeenCalledWith(agentId);
  expect(onDeleted).toHaveBeenCalledOnce();

  harness.deleteAgent.mockRejectedValueOnce(
    new PadcodeApiError({ status: 503, code: "unavailable", message: "Try again" }),
  );
  confirmDeleteAgent(agentId, "Agent one", onDeleted);
  harness.confirms[1]!.onConfirm();
  await vi.waitFor(() =>
    expect(harness.alerts).toEqual([["Could not delete server", "Try again"]]),
  );
  expect(harness.refreshAgents).toHaveBeenCalledTimes(2);
  expect(onDeleted).toHaveBeenCalledOnce();

  harness.deleteAgent.mockRejectedValueOnce(
    new PadcodeApiError({ status: 404, code: "not_found", message: "No such agent" }),
  );
  confirmDeleteAgent(agentId, "Agent one", onDeleted);
  harness.confirms[2]!.onConfirm();
  await vi.waitFor(() => expect(onDeleted).toHaveBeenCalledTimes(2));
  expect(harness.refreshAgents).toHaveBeenCalledTimes(3);
  expect(harness.alerts).toHaveLength(1);
});

it("adds an agent with the name typed into the prompt", async () => {
  promptNewAgent();
  expect(harness.prompts).toHaveLength(1);
  const prompt = harness.prompts[0]!;
  expect(prompt).toMatchObject({ title: "New server", confirmText: "Add" });

  prompt.onConfirm("   ");
  expect(harness.createAgent).not.toHaveBeenCalled();

  prompt.onConfirm("  Fresh agent ");
  await vi.waitFor(() => expect(harness.refreshAgents).toHaveBeenCalledOnce());
  expect(harness.createAgent).toHaveBeenCalledWith("Fresh agent");
});
