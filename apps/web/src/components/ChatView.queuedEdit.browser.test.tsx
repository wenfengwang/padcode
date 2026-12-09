import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily, and its first transform (React Compiler over ~4k lines)
// takes 6-11s; importing it here keeps that out of the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  AGENT_ID,
  ENVIRONMENT_ID,
  installPaddockApp,
  paddockAgent,
  queuedInput,
  sessionWithHistory,
} from "../../test/paddockApp";
import { render } from "../../test/render";

vi.mock(import("~/padcodeApi"), async (original) => {
  const { PADDOCK_MODELS, SIGNED_IN, installedAgents } = await import("../../test/paddockApp");
  return {
    ...(await original()),
    resolveAuthGateState: async () => ({ status: "authenticated" as const, me: SIGNED_IN }),
    fetchAgents: async () => [...installedAgents()],
    fetchModels: async () => PADDOCK_MODELS,
  };
});

vi.mock(import("~/state/paddockClient"), async () => {
  const { fakePaddockClient } = await import("../../test/paddockApp");
  const client = fakePaddockClient();
  return { paddockClientFor: () => client, readPaddockClient: () => client };
});

// Paddock cannot edit a queued input yet (paddock#566): the queue shows, its actions stay inert.
it("lists the session's queued inputs with Edit and Send now mounted but disabled", async () => {
  using _paddock = installPaddockApp(
    [paddockAgent(AGENT_ID, "render")],
    [
      sessionWithHistory("ses_queued", 1, [
        queuedInput("msg_queued_1", "first queued"),
        queuedInput("msg_queued_2", "second queued"),
      ]),
    ],
  );
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/ses_queued`] }),
  );
  await router.load();
  // AppRoot brings its own router and i18n.
  await using _app = await render(<AppRoot router={router} />, { router: false, locale: false });

  const queue = page.getByRole("region", { name: "2 queued messages" });
  await expect.element(queue).toBeVisible();
  const items = queue.getByRole("listitem");
  await expect.element(items.nth(0).getByText("first queued", { exact: true })).toBeVisible();
  await expect.element(items.nth(1).getByText("second queued", { exact: true })).toBeVisible();
  for (const button of queue.getByRole("button", { name: "Edit queued message" }).all()) {
    await expect.element(button).toBeDisabled();
  }
  for (const button of queue.getByRole("button", { name: "Send now" }).all()) {
    await expect.element(button).toBeDisabled();
  }
  expect(queue.getByRole("button", { name: "Edit queued message" }).elements()).toHaveLength(2);
  expect(queue.getByRole("button", { name: "Send now" }).elements()).toHaveLength(2);
  expect(page.getByRole("button", { name: "Update queued message" }).elements()).toHaveLength(0);
});
