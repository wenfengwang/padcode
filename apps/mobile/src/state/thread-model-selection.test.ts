import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
  update: vi.fn(),
  session: vi.fn(),
  alert: vi.fn(),
  release: vi.fn(),
  updateSettings: vi.fn(),
  instanceId: "claude-code",
}));

vi.mock("./paddockClient", () => ({
  whenPaddockClient: () => new Promise(() => {}),

  readPaddockClient: () => ({
    session: (id: string) => {
      mocks.session(id);
      return { config: { update: mocks.update } };
    },
  }),
}));
vi.mock("./threads", async () => {
  const { Atom } = await import("effect/reactivity");
  return {
    environmentThreadShells: {
      threadShellAtom: () =>
        Atom.make(() => ({ modelSelection: { instanceId: mocks.instanceId, model: "x" } })),
    },
  };
});
vi.mock("./queued-run-edit", () => ({
  activeComposerDraftKey: (_threadKey: string, draftKey: string) => draftKey,
  getQueuedRunEdit: () => null,
  isQueuedRunEditSaving: () => false,
}));
vi.mock("./use-composer-drafts", () => ({
  releaseComposerDraftModelSelection: mocks.release,
  updateComposerDraftSettings: mocks.updateSettings,
}));
vi.mock("../components/ui/Dialog", () => ({ alert: mocks.alert }));

const { selectThreadModel } = await import("./thread-model-selection");
const { scopedThreadKey } = await import("../lib/scopedEntities");

const ref = { environmentId: EnvironmentId.make("agt_1"), threadId: ThreadId.make("ses_1") };
const threadKey = scopedThreadKey(ref.environmentId, ref.threadId);
const pick = {
  instanceId: ProviderInstanceId.make("claude-code"),
  model: "claude-opus-5-5",
};

beforeEach(() => {
  for (const mock of [
    mocks.update,
    mocks.session,
    mocks.alert,
    mocks.release,
    mocks.updateSettings,
  ])
    mock.mockReset();
  mocks.instanceId = "claude-code";
});

describe("selectThreadModel", () => {
  it("applies the pick to the running Paddock session and releases the draft pick", async () => {
    mocks.update.mockResolvedValue(undefined);
    selectThreadModel(ref, pick);
    expect(mocks.updateSettings).toHaveBeenCalledWith(threadKey, { modelSelection: pick });
    await vi.waitFor(() => expect(mocks.session).toHaveBeenCalledWith("ses_1"));
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ model: "claude-opus-5-5" }),
    );
    await vi.waitFor(() => expect(mocks.release).toHaveBeenCalledWith(threadKey, pick));
    expect(mocks.alert).not.toHaveBeenCalled();
  });

  it("applies a quick effort change after the model write without writing a stale model", async () => {
    const saved = Promise.withResolvers<void>();
    mocks.update.mockReturnValueOnce(saved.promise).mockResolvedValue(undefined);
    selectThreadModel(ref, pick);
    selectThreadModel(
      ref,
      { ...pick, model: "previous", options: [{ id: "effort", value: "max" }] },
      "effort",
    );
    await vi.waitFor(() => expect(mocks.update).toHaveBeenCalled());
    const initial = mocks.update.mock.calls.slice();
    saved.resolve();
    await vi.waitFor(() => expect(mocks.update).toHaveBeenCalledTimes(2));
    expect(initial).toEqual([[{ model: pick.model, effort: null }]]);
    expect(mocks.update.mock.calls[1]).toEqual([{ effort: "max" }]);
  });

  it("releases a refused pick and tells the user", async () => {
    mocks.update.mockRejectedValue(new Error("model not offered"));
    selectThreadModel(ref, pick);
    await vi.waitFor(() => expect(mocks.alert).toHaveBeenCalled());
    expect(mocks.release).toHaveBeenCalledWith(threadKey, pick);
  });

  it("leaves another harness's pick for the next message", async () => {
    mocks.instanceId = "codex";
    selectThreadModel(ref, pick);
    expect(mocks.updateSettings).toHaveBeenCalled();
    await Promise.resolve();
    expect(mocks.session).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });
});
