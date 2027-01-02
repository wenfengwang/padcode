import { AppAtomRegistryProvider } from "~/rpc/atomRegistry";
import { installAgentDirectory } from "../../../test/paddockApp";
import type { ConfigLayers, LayerConfigInput, Model, PaddockClient } from "@paddockai/client";
import { PaddockProvider } from "@paddockai/react";
import { PADDOCK_DRIVER } from "@t3tools/client-runtime/provider-clients";
import { paddockTestModel } from "@t3tools/client-runtime/testing/paddock-model";
import {
  EnvironmentId,
  ProviderInstanceId,
  type ScopedThreadRef,
  ThreadId,
} from "@t3tools/contracts";
import { DEFAULT_UNIFIED_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";

import { render } from "../../../test/render";
import { useComposerDraftStore } from "../../composerDraftStore";
import { getCustomModelOptionsByInstance } from "../../modelSelection";
import { deriveProviderInstanceEntries } from "../../providerInstances";
import { useAgentSessionProviders } from "../../state/agents";
import { ComposerEffortColumn } from "./ComposerModelEffort";
import { ProviderModelPicker } from "./ProviderModelPicker";
import { useApplyThreadModelPick } from "./useApplyThreadModelPick";

const models: ReadonlyArray<Model> = [
  { ...paddockTestModel("claude-opus-5-5", "anthropic"), efforts: ["low", "max"] },
  { ...paddockTestModel("claude-sonnet-5-5", "anthropic"), harnesses: ["claude-code", "pi"] },
  paddockTestModel("gpt-5.5", "openai"),
  paddockTestModel("model-a", "vendor"),
];
const projectModel = paddockTestModel("team/model-a", "team", "project");
const unfitModel = { ...projectModel, harnesses: ["claude-code", "pi"] };
const listCatalog = () => ({ all: async () => [...models, projectModel] });

const listModels = vi.hoisted(() =>
  vi.fn<(...params: ReadonlyArray<unknown>) => { all: () => Promise<ReadonlyArray<Model>> }>(),
);
const agentIds = vi.hoisted(() => [] as string[]);
vi.mock(import("../../state/paddockClient"), async (original) => {
  const client = {
    agent: (id: string) => {
      agentIds.push(id);
      return {
        models: listModels,
        harnesses: async () => ({
          harnesses: ["claude-code", "codex", "pi"].map((harness) => ({
            harness,
            commands: null,
            subagents: null,
            checkedAt: null,
          })),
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
    fetchAgents: async () => [
      paddockAgent("agt_model_pick", "model pick"),
      paddockAgent("agt_harness_pick", "harness pick"),
      paddockAgent("agt_empty_pick", "empty pick"),
    ],
    fetchModelProviders: async () => [],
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
  const instanceId = entries[0]?.instanceId;
  if (instanceId === undefined) return null;
  return (
    <ProviderModelPicker
      environmentId={threadRef.environmentId}
      activeInstanceId={instanceId}
      model="claude-opus-5-5"
      lockedProvider={PADDOCK_DRIVER}
      lockedContinuationGroupKey={instanceId}
      instanceEntries={entries}
      modelOptionsByInstance={getCustomModelOptionsByInstance(DEFAULT_UNIFIED_SETTINGS, providers)}
      triggerAriaLabel="Choose model"
      effortColumn={
        <ComposerEffortColumn
          traits={{
            provider: PADDOCK_DRIVER,
            instanceId,
            threadRef,
            model: "claude-opus-5-5",
            models: providers[0]!.models,
            onDraftModelOptionsChange: () => void applyThreadModelPick(threadRef, "effort"),
          }}
        />
      }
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
  using _directory = await installAgentDirectory();
  listModels.mockImplementation(() => ({ all: async () => models }));
  const update = vi.fn<(patch: LayerConfigInput) => Promise<unknown>>(async () => ({}));
  const session = vi.fn((_id: string) => ({ config: { update } }));
  const client = { session } as unknown as PaddockClient;

  await using screen = await render(
    <AppAtomRegistryProvider>
      <PaddockProvider client={client}>
        <Picker />
      </PaddockProvider>
    </AppAtomRegistryProvider>,
  );
  const trigger = screen.getByRole("button", { name: "Choose model" });
  await expect.element(trigger).toBeVisible();
  expect(listModels).toHaveBeenCalledWith();
  expect(new Set(agentIds)).toEqual(new Set(["agt_model_pick"]));
  listModels.mockImplementation(listCatalog);
  await trigger.click();
  await expect.element(page.getByRole("radio", { name: "Low" })).toBeVisible();
  expect(page.getByRole("radio").all()).toHaveLength(2);
  await page.getByPlaceholder("Search models...").fill(projectModel.name);
  await page.getByRole("option", { name: /team/ }).click();

  await vi.waitFor(() =>
    expect(update).toHaveBeenCalledWith({ model: projectModel.name, effort: null }),
  );
  expect(session).toHaveBeenCalledWith("ses_model_pick");
  // The picker is still showing the old live report when the user picks Max.
  await page.getByRole("radio", { name: "Max" }).click();
  await vi.waitFor(() => expect(update.mock.calls[1]).toEqual([{ effort: "max" }]));
  // Paddock holds the pick now; the composer no longer keeps its own copy.
  await vi.waitFor(() =>
    expect(
      useComposerDraftStore.getState().getComposerDraft(threadRef)?.modelSelectionExplicit,
    ).not.toBe(true),
  );
});

const HARNESS_AGENT = EnvironmentId.make("agt_harness_pick");

function HarnessPicker(props: { readonly started: boolean; readonly agentId?: EnvironmentId }) {
  const harness = props.started ? "codex" : "claude-code";
  const agentId = props.agentId ?? HARNESS_AGENT;
  const { providers } = useAgentSessionProviders(agentId, {
    harness,
    live: null,
    sessionModel: props.started ? projectModel.name : null,
  });
  const entries = deriveProviderInstanceEntries(providers);
  if (entries.length < 3) return null;
  return (
    <ProviderModelPicker
      environmentId={agentId}
      activeInstanceId={ProviderInstanceId.make(harness)}
      model={props.started ? projectModel.name : "claude-opus-5-5"}
      lockedProvider={props.started ? PADDOCK_DRIVER : null}
      lockedContinuationGroupKey={props.started ? harness : null}
      instanceEntries={entries}
      modelOptionsByInstance={getCustomModelOptionsByInstance(DEFAULT_UNIFIED_SETTINGS, providers)}
      {...(props.started ? {} : { triggerAriaLabel: "Choose model" })}
      onInstanceModelChange={() => {}}
    />
  );
}

it("a new thread picks from every harness, each with the models it runs", async () => {
  using _directory = await installAgentDirectory();
  listModels.mockImplementation(listCatalog);
  await using screen = await render(
    <AppAtomRegistryProvider>
      <HarnessPicker started={false} />
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("button", { name: "Choose model" }).click();
  await expect
    .element(page.getByRole("button", { name: "Claude Code", exact: true }))
    .toBeEnabled();
  await page.getByRole("button", { name: "Codex", exact: true }).click();
  await expect.element(page.getByRole("option", { name: /gpt-5\.5/ })).toBeVisible();
  await expect
    .element(page.getByRole("option", { name: /claude-sonnet-5-5/ }))
    .not.toBeInTheDocument();
  await page.getByRole("button", { name: "Pi", exact: true }).click();
  await expect.element(page.getByRole("option", { name: /team/ })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /gpt-5\.5/ })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /claude-opus-5-5/ })).toBeVisible();
});

it("a new thread says why a harness is out while the catalog is empty", async () => {
  using _directory = await installAgentDirectory();
  listModels.mockImplementation(() => ({ all: async () => [] }));
  await using screen = await render(
    <AppAtomRegistryProvider>
      <HarnessPicker started={false} agentId={EnvironmentId.make("agt_empty_pick")} />
    </AppAtomRegistryProvider>,
  );
  await screen.getByRole("button", { name: "Choose model" }).click();
  await expect
    .element(
      page.getByRole("button", {
        name: "Pi: Unavailable. Paddock offers no models for this harness.",
      }),
    )
    .toBeDisabled();
});

it("a started thread keeps to its own harness, and shows its model when the harness no longer runs it", async () => {
  using _directory = await installAgentDirectory();
  listModels.mockImplementation(() => ({ all: async () => [...models, unfitModel] }));
  await using screen = await render(
    <AppAtomRegistryProvider>
      <HarnessPicker started />
    </AppAtomRegistryProvider>,
  );
  const trigger = screen.getByRole("button", { name: projectModel.name });
  await expect.element(trigger).toHaveTextContent(projectModel.name);
  await trigger.click();
  await expect.element(page.getByRole("button", { name: "Codex", exact: true })).toBeEnabled();
  await expect
    .element(
      page.getByRole("button", {
        name: "Claude Code is unavailable in this session. Start a new session to switch providers.",
      }),
    )
    .toBeDisabled();
  await expect.element(page.getByRole("option", { name: /gpt-5\.5/ })).toBeVisible();
  await expect.element(page.getByRole("option", { name: /claude-opus-5-5/ })).toBeVisible();
});
