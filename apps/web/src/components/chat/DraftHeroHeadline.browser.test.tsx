import { createMemoryHistory } from "@tanstack/react-router";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The draft route loads ChatView lazily; importing it here keeps its first transform out of the test's timeout.
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { useUiStateStore } from "~/uiStateStore";
import { installPaddockApp, paddockAgent } from "../../../test/paddockApp";
import { render } from "../../../test/render";

vi.mock(import("~/padcodeApi"), async (original) => {
  const { PADDOCK_MODELS, SIGNED_IN, installedAgents } = await import("../../../test/paddockApp");
  return {
    ...(await original()),
    resolveAuthGateState: async () => ({ status: "authenticated" as const, me: SIGNED_IN }),
    fetchAgents: async () => [...installedAgents()],
    fetchModels: async () => PADDOCK_MODELS,
  };
});

vi.mock(import("~/state/paddockClient"), async () => {
  const { fakePaddockClient } = await import("../../../test/paddockApp");
  const client = fakePaddockClient();
  return { paddockClientFor: () => client, readPaddockClient: () => client };
});

// Each agent is one workspace, keyed by its agent id and the sandbox workspace.
const workspaceKey = (agentId: string) => `${agentId}:/home/user/workspace`;

it("the new-thread workspace picker follows the manual sidebar order", async () => {
  using _paddock = installPaddockApp(
    [
      paddockAgent("agt_alpha", "alpha"),
      paddockAgent("agt_render", "render"),
      paddockAgent("agt_beta", "beta"),
    ],
    [],
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
    sidebarProjectSortOrder: "manual",
  });
  useUiStateStore.setState({
    projectOrder: [workspaceKey("agt_beta"), workspaceKey("agt_render"), workspaceKey("agt_alpha")],
  });
  using _order = { [Symbol.dispose]: () => useUiStateStore.setState({ projectOrder: [] }) };
  const draftId = DraftId.make("draft-manual-order");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(
      scopeProjectRef(EnvironmentId.make("agt_render"), ProjectId.make("agt_render")),
      draftId,
    );

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  // AppRoot brings its own router and i18n.
  await using _app = await render(<AppRoot router={router} />, { router: false, locale: false });
  const trigger = await vi.waitFor(() => {
    const element = document.querySelector<HTMLElement>("[data-draft-project-trigger]");
    if (!element) throw new Error("The draft workspace picker did not render.");
    return page.elementLocator(element);
  });
  await expect.element(trigger).toHaveTextContent("render");
  await userEvent.click(trigger);
  await expect.element(page.getByRole("option", { name: "Add workspace" })).toBeVisible();

  // The draft's own workspace leads; the rest keep the sidebar's order.
  await vi.waitFor(() => {
    expect(
      page
        .getByRole("option")
        .elements()
        .map((option) => option.textContent),
    ).toEqual([
      expect.stringMatching(/render$/),
      expect.stringMatching(/beta$/),
      expect.stringMatching(/alpha$/),
      "Add workspace",
    ]);
  });
});
