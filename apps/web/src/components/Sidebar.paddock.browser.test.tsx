import type { Session, SessionsFollow } from "@paddockai/client";
import type { ListedAgent } from "@t3tools/client-runtime/agents/directory";
import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
// The thread route loads ChatView lazily; its first transform would eat the test's timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { useUiStateStore } from "~/uiStateStore";
import { getRouter } from "~/router";
import { padcodeServers } from "~/padcodeApi";
import { serverInvitation } from "~/serverInvitation";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { refreshAgentDirectory } from "~/state/agents";
import { render } from "../../test/render";

const paddock = vi.hoisted(() => {
  const agent = {
    id: "agt_sidebar",
    role: "owner",
    projectId: "prj_sidebar",
    template: null,
    templateStatus: null,
    metadata: { name: "Sidebar agent" },
    sandboxProvider: "local",
    sandboxOptions: {},
    createdAt: "2026-12-09T09:00:00.000Z",
    sandbox: { state: "awake" },
    grants: ["sessions:manage", "files:read", "files:write", "terminal", "usage:read"],
  } as unknown as ListedAgent;
  const session = (id: string, metadata: Record<string, string>, running = false): Session => ({
    id,
    agentId: agent.id,
    externalId: null,
    harness: "claude-code",
    cwd: null,
    metadata,
    config: {} as Session["config"],
    createdAt: "2026-12-09T10:00:00.000Z",
    deleted: false,
    summary: {
      running,
      lastTurn: null,
      queued: 0,
      pendingQuestions: [],
      background: [],
      turns: 0,
      turnsDurationMs: 0,
      lastActivityAt: "2026-12-09T11:00:00.000Z",
    },
  });
  const sessions = [
    session("ses_alpha", { title: "Alpha thread", pinned: "2026-12-09T10:30:00.000Z" }),
    { ...session("ses_bravo", { title: "Bravo thread" }), cwd: "other" },
    session("ses_charlie", { title: "Charlie thread", archived: "true" }),
  ];
  const later = { ...session("ses_delta", { title: "Delta thread" }), cwd: "later" };
  const readStates = [
    {
      sessionId: "ses_bravo",
      lastVisitedAt: null,
      markedUnread: false,
      pinnedAt: "2026-12-09T10:30:00.000Z",
      pinOrder: "n",
    },
  ];
  /** What the server says of one agent's sessions: the list, a refusal, or nothing yet. */
  type Answer = ReadonlyArray<Session> | Error | null;
  /** One agent's sessions as the SDK follows them, answered by the test. */
  const list = () => {
    let answer: Answer = null;
    let waiting: Array<() => void> = [];
    const follow = vi.fn(
      () =>
        ({
          cursor: null,
          state: "open",
          reconnect,
          close: () => {},
          async *[Symbol.asyncIterator]() {
            for (let given: Answer = null; ;) {
              if (answer instanceof Error) throw answer;
              if (answer !== given && answer !== null) {
                given = answer;
                yield { kind: "list" as const, sessions: given, hasMore: false };
              } else await new Promise<void>((resolve) => waiting.push(resolve));
            }
          },
        }) satisfies SessionsFollow,
    );
    const reconnect = vi.fn();
    return {
      follow,
      reconnect,
      answer(next: Answer) {
        answer = next;
        for (const wake of waiting.splice(0)) wake();
      },
    };
  };
  return {
    agent,
    agents: [agent],
    sessions,
    later,
    list: list(),
    other: list(),
    readStates,
    update: vi.fn(async () => ({})),
    visit: vi.fn(async (sessionId: string, _update?: unknown) => ({
      sessionId,
      lastVisitedAt: null,
      markedUnread: false,
    })),
    config: vi.fn(async (_agentId: string) => ({ merged: { model: null } }) as never),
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
  fetchAgents: async () => paddock.agents,
  fetchReadState: async () => paddock.readStates,
  putReadState: paddock.visit,
  fetchAgentConfig: paddock.config,
}));

vi.mock(import("~/state/paddockClient"), async (original) => ({
  ...(await original()),
  readPaddockClient: () =>
    ({
      agent: (id: string) => ({
        sessions: { follow: (id === paddock.agent.id ? paddock.list : paddock.other).follow },
      }),
      session: () => ({ update: paddock.update }),
    }) as unknown as ReturnType<Awaited<ReturnType<typeof original>>["readPaddockClient"]>,
}));

async function renderApp(
  next: {
    readonly joining?: boolean;
    readonly refused?: Error;
    readonly otherSessions?: ReadonlyArray<Session>;
  } = {},
) {
  await page.viewport(1400, 900);
  paddock.agents = next.joining ? [] : [paddock.agent];
  for (const list of [paddock.list, paddock.other]) {
    list.follow.mockClear();
    list.reconnect.mockClear();
  }
  if (next.otherSessions) {
    paddock.agents.push({ ...paddock.agent, id: "agt_other", metadata: { name: "Other agent" } });
    paddock.other.answer(
      next.otherSessions.map((session) => ({ ...session, agentId: "agt_other" })),
    );
  }
  paddock.update.mockClear();
  paddock.visit.mockClear();
  paddock.list.answer(next.refused ?? paddock.sessions);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    confirmThreadUnpin: false,
    ...(next.joining ? {} : { onboardingCompletedAt: "2026-01-01T00:00:00.000Z" }),
  });
  refreshAgentDirectory(appAtomRegistry);
  const router = getRouter(createMemoryHistory({ initialEntries: [next.joining ? "/join" : "/"] }));
  await router.load();
  return render(<AppRoot router={router} />, { router: false, locale: false });
}

it("lists the agent's sessions as threads, archived from their metadata and pinned from the user's own list", async () => {
  await using _app = await renderApp();
  const sidebar = page.getByRole("navigation", { name: "Sessions" });
  const bravo = sidebar.getByTestId("sidebar-row-card").filter({ hasText: "Bravo thread" });
  await expect.element(bravo.getByRole("button", { name: "Unpin session" })).toBeInTheDocument();
  const alpha = sidebar.getByTestId("sidebar-row-card").filter({ hasText: "Alpha thread" });
  await expect.element(alpha).toBeInTheDocument();
  expect(alpha.getByRole("button", { name: "Unpin session" }).elements()).toHaveLength(0);
  expect(sidebar.getByText("Charlie thread").elements()).toHaveLength(0);
});

it("unpins a thread in the user's own list, leaving the shared session alone", async () => {
  await using _app = await renderApp();
  const sidebar = page.getByRole("navigation", { name: "Sessions" });
  const bravo = sidebar.getByTestId("sidebar-row-card").filter({ hasText: "Bravo thread" });
  await expect.element(bravo).toBeInTheDocument();
  await userEvent.hover(bravo);
  await userEvent.click(bravo.getByRole("button", { name: "Unpin session" }));
  await expect
    .poll(() => paddock.visit.mock.calls)
    .toContainEqual(["ses_bravo", { pinned: false, pinOrder: null, unsettled: true }]);
  await expect
    .element(bravo.getByRole("button", { name: "Unpin session" }))
    .not.toBeInTheDocument();
  expect(paddock.update).not.toHaveBeenCalled();
});

it.each([false, true])(
  "shows an empty list only after retrying a refused list successfully (other agent: %s)",
  async (withEmptyAgent) => {
    await using _app = await renderApp({
      refused: new Error("list failed"),
      ...(withEmptyAgent ? { otherSessions: [] } : {}),
    });
    const sidebar = page.getByRole("navigation", { name: "Sessions" });
    const failure = sidebar.getByTestId("agent-session-list-failures");
    await expect.element(failure.getByText(/list failed/)).toBeVisible();
    expect(sidebar.element().textContent).not.toMatch(/No sessions yet|No servers yet/);

    const retry = failure.getByRole("button", { name: "Retry" });
    // Automatic retries while Playwright waits for the button must still see the failure.
    retry.element().addEventListener("click", () => paddock.list.answer([]), { once: true });
    await userEvent.click(retry);
    await expect.element(failure).not.toBeInTheDocument();
    expect(paddock.other.follow).toHaveBeenCalledTimes(withEmptyAgent ? 1 : 0);
    expect(paddock.other.reconnect).not.toHaveBeenCalled();
    await expect.element(sidebar.getByText("No sessions yet")).toBeVisible();
  },
);

it("keeps a healthy agent's threads visible when another agent fails", async () => {
  await using _app = await renderApp({
    refused: new Error("list failed"),
    otherSessions: paddock.sessions,
  });
  const sidebar = page.getByRole("navigation", { name: "Sessions" });
  await expect.element(sidebar.getByTestId("agent-session-list-failures")).toBeVisible();
  await expect.element(sidebar.getByText("Alpha thread")).toBeVisible();
});

it("keeps the threads and says what failed while a list that stopped is read again", async () => {
  await using _app = await renderApp();
  const sidebar = page.getByRole("navigation", { name: "Sessions" });
  await expect.element(sidebar.getByText("Alpha thread")).toBeInTheDocument();
  paddock.list.answer(new Error("watch lost"));
  const failure = sidebar.getByTestId("agent-session-list-failures");
  await expect
    .element(failure.getByText("Some sessions on Sidebar agent did not load: watch lost"))
    .toBeInTheDocument();
  paddock.list.answer(null);
  await userEvent.click(failure.getByRole("button", { name: "Retry" }));
  await expect.poll(() => paddock.list.follow.mock.calls.length).toBe(2);
  await expect.element(failure).toBeInTheDocument();
  await expect.element(sidebar.getByText("Alpha thread")).toBeInTheDocument();

  paddock.list.answer([...paddock.sessions, paddock.later]);
  await expect.element(sidebar.getByText("Delta thread")).toBeInTheDocument();
  await expect.element(failure).not.toBeInTheDocument();
  expect(paddock.list.reconnect).not.toHaveBeenCalled();
});

it("does not open the only loaded server when the selected server is unavailable", async () => {
  useUiStateStore.setState({ sidebarProjectScopeKeys: ["server:pending"] });
  using _scope = {
    [Symbol.dispose]: () => useUiStateStore.setState({ sidebarProjectScopeKeys: [] }),
  };
  await using _app = await renderApp();
  const sidebar = page.getByRole("navigation", { name: "Sessions" });
  await expect.element(page.getByRole("button", { name: "Choose a server" })).toBeVisible();
  await expect.element(sidebar.getByText("Alpha thread")).not.toBeInTheDocument();
  await userEvent.click(sidebar.getByRole("button", { name: "Show all servers" }));
  await expect.element(sidebar.getByText("Alpha thread")).toBeInTheDocument();
});

it("keeps all folders of one server visible as sessions arrive, excluding the other server", async () => {
  useUiStateStore.setState({ sidebarProjectScopeKeys: ["server:agt_sidebar"] });
  try {
    await using _app = await renderApp({
      otherSessions: [
        { ...paddock.sessions[0]!, id: "ses_elsewhere", metadata: { title: "Other session" } },
      ],
    });
    const sidebar = page.getByRole("navigation", { name: "Sessions" });
    await expect.element(sidebar.getByText("Alpha thread")).toBeInTheDocument();
    await userEvent.click(sidebar.getByRole("combobox", { name: /Servers: Sidebar agent/ }));
    await expect
      .element(page.getByRole("option", { name: "All servers" }))
      .toHaveAttribute("aria-selected", "false");
    await userEvent.keyboard("{Escape}");

    paddock.list.answer([...paddock.sessions, paddock.later]);
    await expect.element(sidebar.getByText("Delta thread")).toBeInTheDocument();
    await expect.element(sidebar.getByText("Alpha thread")).toBeInTheDocument();
    await expect.element(sidebar.getByText("Other session")).not.toBeInTheDocument();
    await userEvent.click(sidebar.getByRole("combobox", { name: /Servers: Sidebar agent/ }));
    await userEvent.click(page.getByRole("option", { name: /Other agent/ }));
    await expect.element(sidebar.getByText("Other session")).toBeInTheDocument();
    await expect.element(sidebar.getByText("Alpha thread")).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("button", { name: "New session on Other agent" }))
      .toBeVisible();
    await expect
      .element(page.getByRole("button", { name: "Working directory: /home/user/workspace" }))
      .toBeVisible();
  } finally {
    useUiStateStore.setState({ sidebarProjectScopeKeys: [] });
  }
});

it.each([false, true])(
  "opens the joined server's sessions and draft after login (previous server: %s)",
  async (previous) => {
    using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    paddock.visit.mockClear();
    paddock.config.mockClear();
    const token = `inv_${"y".repeat(43)}`;
    serverInvitation.receive(`${window.location.origin}/join#${token}`, window.location.origin);
    const scopes = previous ? ["server:agt_other"] : [];
    useUiStateStore.setState({ sidebarProjectScopeKeys: scopes });
    using cleanup = new DisposableStack();
    cleanup.defer(() => useUiStateStore.setState({ sidebarProjectScopeKeys: [] }));
    cleanup.defer(() => serverInvitation.clear());
    const target = {
      agentId: paddock.agent.id,
      name: "Sidebar agent",
      expiresAt: "2099-01-01T00:00:00Z",
    };
    using preview = vi
      .spyOn(padcodeServers, "preview")
      .mockResolvedValue({ ...target, role: null });
    using accept = vi.spyOn(padcodeServers, "accept").mockImplementation(async () => {
      paddock.agents = [...paddock.agents, { ...paddock.agent, role: "member" }];
      return { ...target, role: "member" };
    });
    await using _app = await renderApp({
      joining: true,
      ...(previous
        ? {
            otherSessions: [
              {
                ...paddock.sessions[0]!,
                id: "ses_elsewhere",
                metadata: { title: "Other session" },
              },
            ],
          }
        : {}),
    });
    const confirm = page.getByRole("button", { name: "Join server", exact: true });
    await expect.element(confirm).toBeVisible();
    expect(preview).toHaveBeenCalledWith(token);
    expect(accept).not.toHaveBeenCalled();
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual(scopes);
    await userEvent.click(confirm);
    const sidebar = page.getByRole("navigation", { name: "Sessions" });
    await expect.element(sidebar.getByText("Alpha thread")).toBeVisible();
    await expect.element(sidebar.getByText("Other session")).not.toBeInTheDocument();
    expect(useUiStateStore.getState().sidebarProjectScopeKeys).toEqual(["server:agt_sidebar"]);
    await expect
      .element(page.getByRole("button", { name: "New session on Sidebar agent" }))
      .toBeVisible();
    expect(accept).toHaveBeenCalledExactlyOnceWith(token);
    expect(paddock.visit).not.toHaveBeenCalled();
    expect(paddock.config).not.toHaveBeenCalledWith(paddock.agent.id);
  },
);
