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
  const { SIGNED_IN, installedAgents } = await import("../../../test/paddockApp");
  return {
    ...(await original()),
    resolveAuthGateState: async () => ({ status: "authenticated" as const, me: SIGNED_IN }),
    fetchAgents: async () => [...installedAgents()],
  };
});

vi.mock(import("~/state/paddockClient"), async () => {
  const { fakePaddockClient } = await import("../../../test/paddockApp");
  const client = fakePaddockClient();
  return {
    whenPaddockClient: async () => client,
    paddockClientFor: () => client,
    readPaddockClient: () => client,
  };
});

// An agent without threads has one project: its sandbox workspace.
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
  const scope = ["server:agt_alpha", "server:agt_render"];
  useUiStateStore.setState({
    projectOrder: [workspaceKey("agt_beta"), workspaceKey("agt_render"), workspaceKey("agt_alpha")],
    sidebarProjectScopeKeys: scope,
  });
  using _order = {
    [Symbol.dispose]: () =>
      useUiStateStore.setState({ projectOrder: [], sidebarProjectScopeKeys: [] }),
  };
  const draftId = DraftId.make("draft-manual-order");
  useComposerDraftStore
    .getState()
    .setProjectDraftThreadId(
      scopeProjectRef(EnvironmentId.make("agt_render"), ProjectId.make("/home/user/workspace")),
      draftId,
    );

  const store = useComposerDraftStore.getState();
  store.setPrompt(draftId, "Only for the render server");
  using _draft = { [Symbol.dispose]: () => store.clearDraftThread(draftId) };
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
  await expect.element(page.getByRole("option", { name: "Manage servers" })).toBeVisible();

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
      "Manage servers",
    ]);
  });
  await userEvent.click(page.getByRole("option", { name: /beta/ }));
  await expect.element(page.getByRole("button", { name: "New session on beta" })).toBeVisible();
  expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual(scope);
  expect(store.getDraftSession(draftId)?.environmentId).toBe("agt_render");
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Only for the render server");
  const betaDraft = store.getDraftSessionByLogicalProjectKey(workspaceKey("agt_beta"))!;
  expect(router.state.location.pathname).toBe(`/draft/${betaDraft.draftId}`);
  expect(store.getComposerDraft(betaDraft.draftId)?.prompt ?? "").toBe("");
});

it("starts a draft in a folder over in the agent's own workspace without a workspace", async () => {
  using _paddock = installPaddockApp(
    [
      {
        ...paddockAgent("agt_alpha", "alpha"),
        metadata: { name: "alpha", projects: JSON.stringify(["/home/user/workspace/app"]) },
      },
    ],
    [],
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const draftId = DraftId.make("draft-without-workspace");
  const store = useComposerDraftStore.getState();
  store.setProjectDraftThreadId(
    scopeProjectRef(EnvironmentId.make("agt_alpha"), ProjectId.make("/home/user/workspace/app")),
    draftId,
  );
  store.setPrompt(draftId, "Keep this draft");
  using _draft = { [Symbol.dispose]: () => store.clearDraftThread(draftId) };

  const router = getRouter(createMemoryHistory({ initialEntries: [`/draft/${draftId}`] }));
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false, locale: false });
  const startWithout = page.getByRole("button", { name: "Use default folder" });
  await expect.element(startWithout).toBeVisible();
  await userEvent.click(startWithout);
  await expect
    .poll(() => useComposerDraftStore.getState().getDraftSession(draftId)?.projectId)
    .toBe("/home/user/workspace");
  await expect.element(startWithout).not.toBeInTheDocument();
  await userEvent.click(
    page.getByRole("button", { name: "Working directory: /home/user/workspace" }),
  );
  await userEvent.click(page.getByRole("option", { name: /Browse folder/ }));
  const input = page.getByPlaceholder(/Enter path/);
  await userEvent.fill(input, "/home/user/scratch");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect
    .element(page.getByRole("button", { name: "Working directory: /home/user/scratch" }))
    .toBeVisible();
  expect(store.getDraftSession(draftId)).toMatchObject({
    environmentId: "agt_alpha",
    projectId: "/home/user/scratch",
  });
  expect(store.getComposerDraft(draftId)?.prompt).toBe("Keep this draft");
});
