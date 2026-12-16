import type { ConfigLayers, LayerConfigInput, Model, PaddockClient } from "@paddockai/client";
import { PaddockProvider } from "@paddockai/react";
import {
  EnvironmentId,
  type ProviderInstanceId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { useComposerDraftStore } from "../../composerDraftStore";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { useAgentSessionProviders } from "../../state/agents";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { useApplyThreadModelPick } from "./useApplyThreadModelPick";

const models: ReadonlyArray<Model> = [
  { name: "claude-opus-5-5", harness: "claude-code", provider: "anthropic", scope: "deployment" },
  { name: "claude-sonnet-5-5", harness: "claude-code", provider: "anthropic", scope: "deployment" },
];

const listModels = vi.hoisted(() =>
  vi.fn<(params: { harness: string }) => { all: () => Promise<ReadonlyArray<Model>> }>(),
);
const agentIds = vi.hoisted(() => [] as string[]);
vi.mock(import("../../state/paddockClient"), async (original) => {
  const client = {
    agent: (id: string) => {
      agentIds.push(id);
      return {
        models: listModels,
        harnesses: async () => ({
          harnesses: [{ harness: "claude-code", commands: null, subagents: null, checkedAt: null }],
        }),
      };
    },
  } as unknown as PaddockClient;
  return {
    ...(await original()),
    readPaddockClient: () => client,
    whenPaddockClient: async () => client,
  };
});
vi.mock(import("../../padcodeApi"), async (original) => {
  const { paddockAgent } = await import("../../../test/paddockApp");
  return {
    ...(await original()),
    fetchAgents: async () => [paddockAgent("agt_model_pick", "model pick")],
    fetchAgentConfig: async () =>
      ({ merged: { model: "claude-opus-5-5" } }) as unknown as ConfigLayers,
  };
});

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("agt_model_pick"),
  threadId: ThreadId.make("ses_model_pick"),
};

function Picker() {
  const { providers } = useAgentSessionProviders(threadRef.environmentId, {
    harness: "claude-code",
    live: null,
    sessionModel: "claude-opus-5-5",
  });
  const applyThreadModelPick = useApplyThreadModelPick();
  const entries = deriveProviderInstanceEntries(providers);
  const options = new Map<ProviderInstanceId, ReadonlyArray<{ slug: string; name: string }>>(
    providers.map((provider) => [provider.instanceId, provider.models]),
  );
  const instanceId = entries[0]?.instanceId;
  if (instanceId === undefined) return null;
  return (
    <ProviderModelPicker
      environmentId={threadRef.environmentId}
      activeInstanceId={instanceId}
      model="claude-opus-5-5"
      lockedProvider={null}
      instanceEntries={entries}
      modelOptionsByInstance={options}
      triggerAriaLabel="Choose model"
      onInstanceModelChange={(pickedInstanceId, model) => {
        useComposerDraftStore
          .getState()
          .setModelSelection(
            threadRef,
            { instanceId: pickedInstanceId, model },
            { explicit: true, replaceOptions: true },
          );
        void applyThreadModelPick(threadRef);
      }}
    />
  );
}

it("a model picked for an existing thread reaches the Paddock session config before any message is sent", async () => {
  listModels.mockReturnValue({ all: async () => models });
  const update = vi.fn<(patch: LayerConfigInput) => Promise<unknown>>(async () => ({}));
  const session = vi.fn((_id: string) => ({ config: { update } }));
  const client = { session } as unknown as PaddockClient;

  await using screen = await render(
    <PaddockProvider client={client}>
      <Picker />
    </PaddockProvider>,
  );
  await vi.waitFor(() => expect(listModels).toHaveBeenCalledWith({ harness: "claude-code" }));
  expect(new Set(agentIds)).toEqual(new Set(["agt_model_pick"]));
  await screen.getByRole("button", { name: "Choose model" }).click();
  await page.getByRole("option", { name: /claude-sonnet-5-5/ }).click();

  await vi.waitFor(() =>
    expect(update).toHaveBeenCalledWith({ model: "claude-sonnet-5-5", effort: null }),
  );
  expect(session).toHaveBeenCalledWith("ses_model_pick");
  // Paddock holds the pick now; the composer no longer keeps its own copy.
  await vi.waitFor(() =>
    expect(
      useComposerDraftStore.getState().getComposerDraft(threadRef)?.modelSelectionExplicit,
    ).not.toBe(true),
  );
});
