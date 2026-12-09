import type { Agent, Session } from "@paddockai/client";
import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { render } from "../../test/render";

const paddock = vi.hoisted(() => {
  const agent = {
    id: "agt_sidebar",
    projectId: "prj_sidebar",
    template: null,
    templateStatus: null,
    metadata: { name: "Sidebar agent" },
    sandboxProvider: "builtin",
    sandboxOptions: {},
    idleSleepSeconds: null,
    createdAt: "2026-12-09T09:00:00.000Z",
  } as unknown as Agent;
  const session = (id: string, metadata: Record<string, string>, running = false): Session => ({
    id,
    agentId: agent.id,
    key: null,
    harness: "claude-code",
    cwd: null,
    metadata,
    config: {} as Session["config"],
    createdAt: "2026-12-09T10:00:00.000Z",
    deleted: false,
    summary: {
      running,
      turnCount: 1,
      lastTurn: null,
      queued: 0,
      pendingQuestions: [],
      background: { threads: 0, tasks: 0 },
      lastActivityAt: "2026-12-09T11:00:00.000Z",
    },
  });
  return {
    agent,
    sessions: [
      session("ses_alpha", { title: "Alpha thread" }),
      session("ses_bravo", {
        title: "Bravo thread",
        pinned: "2026-12-09T10:30:00.000Z",
        pinOrder: "a0",
      }),
      session("ses_charlie", { title: "Charlie thread", archived: "true" }),
    ],
    update: vi.fn(async () => ({})),
  };
});

vi.mock(import("~/padcodeApi"), async (original) => ({
  ...(await original()),
  resolveAuthGateState: async () => ({
    status: "authenticated" as const,
    me: {
      userId: "user",
      email: "user@example.com",
      projectId: "prj_sidebar",
      paddockBaseUrl: "http://paddock.invalid",
    },
  }),
  fetchAgents: async () => [paddock.agent],
}));

vi.mock(import("@paddockai/react"), async (original) => ({
  ...(await original()),
  useSessions: () => ({
    sessions: paddock.sessions,
    loading: false,
    hasMore: false,
    loadMore: async () => {},
    loadingMore: false,
    error: null,
  }),
}));

vi.mock(import("~/state/paddockClient"), async (original) => ({
  ...(await original()),
  readPaddockClient: () =>
    ({ session: () => ({ update: paddock.update }) }) as unknown as ReturnType<
      Awaited<ReturnType<typeof original>>["readPaddockClient"]
    >,
}));

async function renderApp() {
  await page.viewport(1400, 900);
  paddock.update.mockClear();
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    confirmThreadUnpin: false,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  return render(<AppRoot router={router} />, { router: false, locale: false });
}

it("lists the agent's sessions as threads, pinned and archived from their metadata", async () => {
  await using _app = await renderApp();
  const sidebar = page.getByRole("navigation", { name: "Threads" });
  await expect.element(sidebar.getByText("Alpha thread")).toBeInTheDocument();
  const bravo = sidebar.getByTestId("sidebar-row-card").filter({ hasText: "Bravo thread" });
  await expect.element(bravo.getByRole("button", { name: "Unpin thread" })).toBeInTheDocument();
  expect(sidebar.getByText("Charlie thread").elements()).toHaveLength(0);
});

it("unpins a thread through its session metadata", async () => {
  await using _app = await renderApp();
  const sidebar = page.getByRole("navigation", { name: "Threads" });
  const bravo = sidebar.getByTestId("sidebar-row-card").filter({ hasText: "Bravo thread" });
  await expect.element(bravo).toBeInTheDocument();
  await userEvent.hover(bravo);
  await userEvent.click(bravo.getByRole("button", { name: "Unpin thread" }));
  await expect
    .poll(() => paddock.update.mock.calls[0])
    .toEqual([{ metadata: { pinned: null, pinOrder: null } }, expect.anything()]);
});
