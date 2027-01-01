import type { ExecRequest } from "@paddockai/client";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId, TurnItemId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { createMemoryHistory } from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { AppRoot } from "~/AppRoot";
// Loaded lazily by the app; importing them here keeps their first transform out of the timeout.
import "~/components/ChatView";
import { recallCheckoutIsRepo } from "~/components/ChatView.logic";
import "~/components/DiffPanel";
import { useDiffPanelStore } from "~/diffPanelStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { getRouter } from "~/router";
import {
  AGENT_ID,
  ENVIRONMENT_ID,
  installPaddockApp,
  paddockAgent,
  sessionWithHistory,
} from "../../test/paddockApp";
import { render } from "../../test/render";

const sandbox = vi.hoisted(() => ({
  folderRead: Promise.resolve(),
  folderIsRepo: false,
  repositories: [] as ReadonlyArray<string>,
  scans: 0,
}));

vi.mock(import("~/padcodeApi"), async (original) => {
  const { SIGNED_IN, installedAgents } = await import("../../test/paddockApp");
  return {
    ...(await original()),
    resolveAuthGateState: async () => ({ status: "authenticated" as const, me: SIGNED_IN }),
    fetchAgents: async () => [...installedAgents()],
    // A Git script exits with 3 outside a repository; the scan lists the ones inside the folder.
    execInAgent: async (_agentId: string, request: ExecRequest) => {
      const result = { stdout: "", stderr: "", exitCode: 0 };
      if (request.command.some((part) => part.startsWith("find . "))) {
        sandbox.scans += 1;
        return {
          ...result,
          stdout: sandbox.repositories.map((name) => `./${name}/.git\n`).join(""),
        } as never;
      }
      await sandbox.folderRead;
      return { ...result, exitCode: sandbox.folderIsRepo ? 0 : 3 } as never;
    },
  };
});

vi.mock(import("~/state/paddockClient"), async () => {
  const { fakePaddockClient } = await import("../../test/paddockApp");
  const client = fakePaddockClient();
  return {
    paddockClientFor: () => client,
    readPaddockClient: () => client,
    whenPaddockClient: async () => client,
  };
});

const NOT_REPOSITORY = /this workspace is not a git repository/;
const launcherDiff = () =>
  page.getByLabelText("Open a surface").getByRole("button", { name: /^Diff/ });
const pickRepository = (name: string) =>
  page.getByRole("button", { name: `Repository: ${name}`, exact: true });
const pressDiffShortcut = () => userEvent.keyboard("{Control>}d{/Control}");
const folderKnown = (sessionId: string, isRepo: boolean) =>
  vi.waitFor(() => expect(recallCheckoutIsRepo(ENVIRONMENT_ID, `/work/${sessionId}`)).toBe(isRepo));
const folderKnownPlain = (sessionId: string) => folderKnown(sessionId, false);

async function openSession(sessionId: string, repositories: ReadonlyArray<string>) {
  // Wide enough for the panel to sit beside the chat instead of over it.
  await page.viewport(1400, 900);
  sandbox.repositories = repositories;
  sandbox.scans = 0;
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make(sessionId));
  const session = { ...sessionWithHistory(sessionId, 1), cwd: `/work/${sessionId}` };
  const paddock = installPaddockApp([paddockAgent(AGENT_ID, "render")], [session]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${sessionId}`] }),
  );
  await router.load();
  const app = await render(<AppRoot router={router} />, { router: false, locale: false });
  await expect.element(page.getByText(`Answer 0 for ${sessionId}.`)).toBeVisible();
  return {
    threadRef,
    async [Symbol.asyncDispose]() {
      await app[Symbol.asyncDispose]();
      paddock[Symbol.dispose]();
      sandbox.folderRead = Promise.resolve();
      sandbox.folderIsRepo = false;
      useRightPanelStore.setState({ byThreadKey: {} });
      useDiffPanelStore.setState({ byThreadKey: {} });
    },
  };
}

it.each([
  { sessionId: "ses_several", repositories: ["a", "b"], picked: "Select a repository" },
  { sessionId: "ses_one", repositories: ["a"], picked: "a" },
])(
  "opens Diff from every entry in a plain folder holding $repositories",
  async ({ sessionId, repositories, picked }) => {
    await using app = await openSession(sessionId, repositories);
    await folderKnownPlain(sessionId);
    const panel = useRightPanelStore.getState();

    panel.show(app.threadRef);
    await expect.element(launcherDiff()).toBeVisible();
    expect(sandbox.scans).toBe(0);
    await userEvent.click(launcherDiff());
    await expect.element(pickRepository(picked)).toBeVisible();

    panel.closeAllSurfaces(app.threadRef);
    await expect.element(pickRepository(picked)).not.toBeInTheDocument();
    await pressDiffShortcut();
    await expect.element(pickRepository(picked)).toBeVisible();

    panel.closeAllSurfaces(app.threadRef);
    panel.open(app.threadRef, "files");
    await userEvent.click(page.getByRole("button", { name: "Add panel surface" }));
    await userEvent.click(page.getByRole("menuitem", { name: /^Diff/ }));
    await expect.element(pickRepository(picked)).toBeVisible();
  },
);

it("closes every Diff entry once the panel found no repository", async () => {
  await using app = await openSession("ses_none", []);
  await folderKnownPlain("ses_none");
  const panel = useRightPanelStore.getState();
  panel.show(app.threadRef);
  await userEvent.click(launcherDiff());
  await expect.element(page.getByText(NOT_REPOSITORY)).toBeVisible();

  panel.closeAllSurfaces(app.threadRef);
  panel.show(app.threadRef);
  await expect.element(page.getByLabelText("Open a surface")).toBeVisible();
  await expect.element(launcherDiff()).not.toBeInTheDocument();

  const surfaces = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, app.threadRef).surfaces;
  await pressDiffShortcut();
  expect(surfaces()).toEqual([]);

  panel.open(app.threadRef, "files");
  await userEvent.click(page.getByRole("button", { name: "Add panel surface" }));
  await expect
    .element(page.getByRole("menuitem", { name: /^Diff/ }))
    .toHaveAttribute("aria-disabled", "true");
  await userEvent.keyboard("{Escape}");

  // A tool call's diff needs no repository, so the shortcut still brings it back.
  panel.closeAllSurfaces(app.threadRef);
  useDiffPanelStore.getState().selectToolCall(app.threadRef, {
    threadId: app.threadRef.threadId,
    itemId: TurnItemId.make("edit"),
    revision: "1",
  });
  await pressDiffShortcut();
  expect(surfaces()).toMatchObject([{ kind: "diff" }]);
});

it("offers Diff while the folder is not read yet", async () => {
  const read = Promise.withResolvers<void>();
  sandbox.folderRead = read.promise;
  await using app = await openSession("ses_unread", []);
  useRightPanelStore.getState().show(app.threadRef);
  await expect.element(launcherDiff()).toBeVisible();
  read.resolve();
  await folderKnownPlain("ses_unread");
  await expect.element(launcherDiff()).toBeVisible();
  expect(sandbox.scans).toBe(0);
});

it("keeps offering Diff in a worktree that holds no other repository", async () => {
  sandbox.folderIsRepo = true;
  await using app = await openSession("ses_worktree", []);
  await folderKnown("ses_worktree", true);
  const panel = useRightPanelStore.getState();
  panel.show(app.threadRef);
  await userEvent.click(launcherDiff());
  await vi.waitFor(() => expect(sandbox.scans).toBe(1));
  await expect.element(page.getByText(NOT_REPOSITORY)).not.toBeInTheDocument();
  panel.closeAllSurfaces(app.threadRef);
  panel.show(app.threadRef);
  await expect.element(launcherDiff()).toBeVisible();
});
