import { EnvironmentId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { runAtomCommand } from "../state/runtime.ts";
import { createAgentCommands } from "./commands.ts";

class ApiError {
  readonly status: number;
  constructor(status: number) {
    this.status = status;
  }
}

function harness(role: string | null = "owner") {
  const api = {
    createAgent: vi.fn(async (_name: string, _sandboxProvider: string) => ({ id: "agt_fresh" })),
    renameAgent: vi.fn(async (_agentId: string, _name: string): Promise<unknown> => ({})),
    deleteAgent: vi.fn(async (_agentId: string): Promise<unknown> => ({})),
    upgradeAgent: vi.fn(async (_agentId: string): Promise<unknown> => ({})),
  };
  const refreshAgentDirectory = vi.fn();
  const agentEntryAtom = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make(role === null ? null : { displayName: "Agent one", agent: { role } }),
  );
  const commands = createAgentCommands({
    api,
    toError: (cause) => (cause instanceof ApiError ? cause : new ApiError(0)),
    isGone: (error) => error.status === 404,
    directory: { agentEntryAtom, refreshAgentDirectory } as never,
  });
  const registry = AtomRegistry.make();
  const run = <W, A>(command: Parameters<typeof runAtomCommand<W, A, ApiError>>[1], input: W) =>
    runAtomCommand(registry, command, input, { reportFailure: false });
  return { api, refreshAgentDirectory, commands, run };
}

const environmentId = EnvironmentId.make("agt_one");

function failure(result: Awaited<ReturnType<ReturnType<typeof harness>["run"]>>) {
  return result._tag === "Failure" ? Cause.squash(result.cause) : null;
}

describe("agent commands", () => {
  it("creates an agent with the trimmed name on the chosen sandbox provider and reads the directory again", async () => {
    const { api, refreshAgentDirectory, commands, run } = harness();
    expect(
      await run(commands.create, { name: "  Fresh ", sandboxProvider: "sbp_chosen" }),
    ).toMatchObject({
      _tag: "Success",
      value: "agt_fresh",
    });
    expect(api.createAgent).toHaveBeenCalledExactlyOnceWith("Fresh", "sbp_chosen");
    expect(refreshAgentDirectory).toHaveBeenCalledOnce();

    api.createAgent.mockRejectedValueOnce(new ApiError(409));
    expect(
      failure(await run(commands.create, { name: "Fresh", sandboxProvider: "sbp_chosen" })),
    ).toEqual(new ApiError(409));
    expect(refreshAgentDirectory).toHaveBeenCalledOnce();
  });

  it.each(["member", null])("refuses management without listed ownership (%s)", async (role) => {
    const { api, commands, run } = harness(role);
    expect((await run(commands.rename, { environmentId, name: "Other" }))._tag).toBe("Failure");
    expect((await run(commands.upgrade, { environmentId }))._tag).toBe("Failure");
    expect((await run(commands.remove, { environmentId }))._tag).toBe("Failure");
    expect(api.renameAgent).not.toHaveBeenCalled();
    expect(api.upgradeAgent).not.toHaveBeenCalled();
    expect(api.deleteAgent).not.toHaveBeenCalled();
  });

  it("renames only to a new, non-empty name", async () => {
    const { api, refreshAgentDirectory, commands, run } = harness();
    expect((await run(commands.rename, { environmentId, name: " Agent one " }))._tag).toBe(
      "Success",
    );
    expect((await run(commands.rename, { environmentId, name: "   " }))._tag).toBe("Success");
    expect(api.renameAgent).not.toHaveBeenCalled();

    expect((await run(commands.rename, { environmentId, name: " Agent two " }))._tag).toBe(
      "Success",
    );
    expect(api.renameAgent).toHaveBeenCalledExactlyOnceWith(environmentId, "Agent two");
    expect(refreshAgentDirectory).toHaveBeenCalledOnce();
  });

  it("reads the directory after a delete either way, and an agent already gone counts as deleted", async () => {
    const { api, refreshAgentDirectory, commands, run } = harness();
    expect((await run(commands.remove, { environmentId }))._tag).toBe("Success");
    expect(api.deleteAgent).toHaveBeenCalledWith(environmentId);

    api.deleteAgent.mockRejectedValueOnce(new ApiError(404));
    expect((await run(commands.remove, { environmentId }))._tag).toBe("Success");

    api.deleteAgent.mockRejectedValueOnce(new ApiError(503));
    expect(failure(await run(commands.remove, { environmentId }))).toEqual(new ApiError(503));
    expect(refreshAgentDirectory).toHaveBeenCalledTimes(3);
  });

  it("reads the directory again only after an upgrade succeeds", async () => {
    const { api, refreshAgentDirectory, commands, run } = harness();
    api.upgradeAgent.mockRejectedValueOnce(new ApiError(502));
    expect(failure(await run(commands.upgrade, { environmentId }))).toEqual(new ApiError(502));
    expect(refreshAgentDirectory).not.toHaveBeenCalled();

    expect((await run(commands.upgrade, { environmentId }))._tag).toBe("Success");
    expect(api.upgradeAgent).toHaveBeenCalledWith(environmentId);
    expect(refreshAgentDirectory).toHaveBeenCalledOnce();
  });
});
