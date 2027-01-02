import type { Model } from "@paddockai/client";
import { paddockTestModel } from "@t3tools/client-runtime/testing/paddock-model";
import { createMemoryHistory } from "@tanstack/react-router";
import { type ModelSelection, ProviderInstanceId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createModelSelection } from "@t3tools/shared/model";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { AGENT_ID, installPaddockApp, paddockAgent } from "../../test/paddockApp";
import { act, render } from "../../test/render";

const fake = vi.hoisted(() => ({
  models: [] as ReadonlyArray<Model> | null,
  created: [] as Array<{
    readonly harness?: string;
    readonly config?: { readonly model?: string };
  }>,
}));

vi.mock(import("~/padcodeApi"), async (original) => {
  const { SIGNED_IN, installedAgents } = await import("../../test/paddockApp");
  return {
    ...(await original()),
    resolveAuthGateState: async () => ({ status: "authenticated" as const, me: SIGNED_IN }),
    fetchAgents: async () => [...installedAgents()],
    fetchAgentConfig: async () => ({ merged: { model: "claude-opus-5-5" } }) as never,
    fetchModelProviders: async () => [],
  };
});

vi.mock(import("~/state/paddockClient"), async () => {
  const { fakePaddockClient } = await import("../../test/paddockApp");
  const base = fakePaddockClient();
  const client = {
    ...base,
    agent: (agentId: string) => {
      const agent = base.agent(agentId);
      return {
        ...agent,
        models: () => ({
          all: async () => {
            if (fake.models === null) throw new Error("The models could not be read.");
            return fake.models;
          },
        }),
        harnesses: async () => ({
          harnesses: ["claude-code", "codex"].map((harness) => ({
            harness,
            commands: [],
            subagents: null,
            checkedAt: null,
          })),
        }),
        sessions: {
          ...agent.sessions,
          create: async (request: (typeof fake.created)[number]) => {
            fake.created.push(request);
            return new Promise(() => {});
          },
        },
      };
    },
  } as unknown as typeof base;
  return {
    paddockClientFor: () => client,
    readPaddockClient: () => client,
    whenPaddockClient: async () => client,
  };
});

const claude = ProviderInstanceId.make("claude-code");
const codex = ProviderInstanceId.make("codex");
const pi = ProviderInstanceId.make("pi");
const CATALOG: ReadonlyArray<Model> = [
  { ...paddockTestModel("claude-opus-5-5", "anthropic"), harnesses: ["claude-code"] },
  { ...paddockTestModel("claude-haiku-5", "anthropic"), harnesses: ["claude-code"] },
  { ...paddockTestModel("gpt-5.5", "openai"), harnesses: ["codex", "pi", "native"] },
];

/** Opens a new session with `pick` stored, sends "hello", and returns what was shown and asked. */
async function sendFromDraft(input: {
  readonly pick: ModelSelection | null;
  readonly from: "draft" | "sticky";
  readonly models?: ReadonlyArray<Model> | null;
  readonly hidden?: ReadonlyArray<string>;
}) {
  fake.created.length = 0;
  fake.models = input.models === undefined ? CATALOG : input.models;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    providerModelPreferences: {
      [claude]: { hiddenModels: [...(input.hidden ?? [])], modelOrder: [] },
    },
  });
  using _paddock = installPaddockApp([paddockAgent(AGENT_ID, "render")], []);
  useComposerDraftStore.setState({
    stickyModelSelectionByProvider: {},
    stickyActiveProvider: null,
  });
  const store = useComposerDraftStore.getState();
  if (input.from === "sticky") store.setStickyModelSelection(input.pick);
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false, locale: false });
  await vi.waitFor(() => expect(router.state.location.pathname).toMatch(/^\/draft\//));
  const draftId = DraftId.make(router.state.location.pathname.split("/")[2]!);
  if (input.from === "draft" && input.pick)
    await act(() => store.setModelSelection(draftId, input.pick, { explicit: true }));

  const picker = page.getByRole("button", { name: /^(claude|gpt)-/ });
  await expect.element(picker).toBeVisible();
  await userEvent.click(page.getByText("Ask anything. @ files, $ skills, / commands"));
  await userEvent.keyboard("hello");
  const shown = picker.element().textContent;
  const stored = useComposerDraftStore
    .getState()
    .getComposerDraft(draftId)?.modelSelectionByProvider;
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(fake.created).toHaveLength(1));
  const { harness, config } = fake.created[0]!;
  return { shown, stored, harness, model: config?.model };
}

describe("a new session's model", () => {
  it.each(["draft", "sticky"] as const)(
    "is the agent's own, shown and sent, when the %s pick is on a harness that cannot run it",
    async (from) => {
      const pick = createModelSelection(claude, "gpt-5.5");
      const sent = await sendFromDraft({ pick, from });
      expect(sent).toMatchObject({ shown: "claude-opus-5-5", stored: { [claude]: pick } });
      // The request leaves the agent config's model out.
      expect([sent.harness, sent.model]).toEqual(["claude-code", undefined]);
    },
  );

  it("is the agent's own when the agent lacks the picked harness", async () => {
    const sent = await sendFromDraft({ pick: createModelSelection(pi, "gpt-5.5"), from: "sticky" });
    expect([sent.shown, sent.harness, sent.model]).toEqual([
      "claude-opus-5-5",
      "claude-code",
      undefined,
    ]);
  });

  it("is the one shown when the picked model is hidden", async () => {
    const sent = await sendFromDraft({
      pick: createModelSelection(claude, "claude-haiku-5"),
      from: "draft",
      hidden: ["claude-haiku-5"],
    });
    expect([sent.shown, sent.model]).toEqual(["claude-opus-5-5", "claude-opus-5-5"]);
  });

  it("is the pick when it fits", async () => {
    const sent = await sendFromDraft({
      pick: createModelSelection(codex, "gpt-5.5"),
      from: "draft",
    });
    expect([sent.shown, sent.harness, sent.model]).toEqual(["gpt-5.5", "codex", "gpt-5.5"]);
  });

  it("leaves the model to the agent config without a pick", async () => {
    const sent = await sendFromDraft({ pick: null, from: "draft" });
    expect([sent.shown, sent.harness, sent.model]).toEqual([
      "claude-opus-5-5",
      "claude-code",
      undefined,
    ]);
  });

  it("stays the pick while the agent's models cannot be read", async () => {
    const sent = await sendFromDraft({
      pick: createModelSelection(claude, "claude-haiku-5"),
      from: "draft",
      models: null,
    });
    expect(sent.shown).toContain("claude-haiku-5");
    expect(sent.model).toBe("claude-haiku-5");
  });
});
