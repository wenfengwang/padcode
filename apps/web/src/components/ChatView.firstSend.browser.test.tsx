import type { InputItem, Session, SessionSnapshot } from "@paddockai/client";
import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { subscribeDraftThreadPromotion } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { environmentThreadShells } from "~/state/threads";
import {
  AGENT_ID,
  ENVIRONMENT_ID,
  installPaddockApp,
  paddockAgent,
  queuedInput,
  sessionWithHistory,
} from "../../test/paddockApp";
import { act, render } from "../../test/render";

const SESSION_ID = "ses_first";
const TITLE = "First thread";
const TEXT = "first message of a new thread";

const fake = vi.hoisted(() => ({
  created: null as SessionSnapshot | null,
  firstLoad: Promise.withResolvers<void>(),
  listed: [] as ReadonlyArray<Session>,
  listeners: new Set<() => void>(),
  visits: [] as string[],
}));

vi.mock(import("~/padcodeApi"), async (original) => {
  const { SIGNED_IN, installedAgents } = await import("../../test/paddockApp");
  return {
    ...(await original()),
    resolveAuthGateState: async () => ({ status: "authenticated" as const, me: SIGNED_IN }),
    fetchAgents: async () => [...installedAgents()],
    putReadState: async (sessionId, update) => {
      fake.visits.push(sessionId);
      return {
        sessionId,
        lastVisitedAt: update.lastVisitedAt ?? null,
        markedUnread: update.markedUnread ?? false,
      };
    },
  };
});

// Creating a session answers at once. The agent's list shows what the test lists, and the new
// session's watch yields its snapshot only once the test releases its first load.
vi.mock(import("~/state/paddockClient"), async () => {
  const { fakePaddockClient } = await import("../../test/paddockApp");
  const base = fakePaddockClient();
  const client = {
    ...base,
    agent: (agentId: string) => {
      const agent = base.agent(agentId);
      return {
        ...agent,
        sessions: {
          ...agent.sessions,
          follow: () => ({
            get sessions() {
              return fake.listed;
            },
            loading: false,
            hasMore: false,
            loadingMore: false,
            error: null,
            loadMore: async () => {},
            subscribe: (listener: () => void) => {
              fake.listeners.add(listener);
              return () => fake.listeners.delete(listener);
            },
            reconnect: () => {},
            close: () => {},
          }),
          create: async (request: {
            message: Parameters<typeof createdSession>[0];
            cwd?: string;
            harness?: string;
          }) => {
            fake.created = {
              ...createdSession(request.message),
              agentId,
              cwd: request.cwd ?? null,
              harness: request.harness ?? "",
            };
            return {
              session: { id: SESSION_ID },
              created: true,
              messageId: request.message.messageId,
            };
          },
        },
      };
    },
    session: (sessionId: string) => {
      const session = base.session(sessionId);
      if (sessionId !== SESSION_ID) return session;
      return {
        ...session,
        watch: () => ({
          close: () => {},
          reconnect: () => {},
          async *[Symbol.asyncIterator]() {
            await fake.firstLoad.promise;
            yield { kind: "snapshot", session: fake.created, cursor: "c" };
            yield { kind: "synced", cursor: "c" };
            await new Promise(() => {});
          },
        }),
      };
    },
  } as unknown as typeof base;
  return {
    paddockClientFor: () => client,
    readPaddockClient: () => client,
    whenPaddockClient: async () => client,
  };
});

/** The session Paddock creates with the message: idle, the message queued for its first turn. */
function createdSession(message: {
  readonly messageId: string;
  readonly text: string;
  readonly metadata?: Record<string, unknown>;
}): SessionSnapshot {
  const snapshot = sessionWithHistory(SESSION_ID, 0);
  const input = queuedInput(message.messageId, message.text);
  return {
    ...snapshot,
    metadata: { title: TITLE },
    summary: { ...snapshot.summary, queued: 1 },
    queue: [
      {
        ...input,
        queuedDuringTurn: null,
        message: { ...input.message, metadata: message.metadata ?? {} },
      } as InputItem,
    ],
  };
}

/** Lists the new session on its agent as running its first turn, as the agent's watch reports it. */
function listCreatedSession() {
  const {
    threads: _threads,
    turns: _turns,
    nextCursor: _nextCursor,
    items: _items,
    tasks: _tasks,
    queue: _queue,
    markers: _markers,
    cursor: _cursor,
    live: _live,
    ...session
  } = fake.created!;
  const at = { occurredAt: session.createdAt, recordedAt: session.createdAt };
  fake.listed = [
    {
      ...session,
      summary: {
        ...session.summary,
        running: true,
        lastTurn: { id: "trn_1", state: "running", startedAt: at, endedAt: null },
      },
    } as unknown as Session,
  ];
  for (const listener of fake.listeners) listener();
}

function setup() {
  fake.created = null;
  fake.firstLoad = Promise.withResolvers<void>();
  fake.listed = [];
  fake.listeners.clear();
  fake.visits.length = 0;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
}

const composerEditor = () => document.querySelector('[contenteditable="true"]');

/** Records the thread view after every change: the sent bubble, the composer, the opening spinner. */
function watchThreadView() {
  const seen: Array<{ bubble: boolean; composer: boolean; opening: boolean }> = [];
  const observer = new MutationObserver(() => {
    seen.push({
      bubble: Array.from(
        document.querySelectorAll('[data-timeline-row-kind="message"][data-message-role="user"]'),
      ).some((row) => row.textContent?.includes(TEXT)),
      composer: composerEditor() !== null,
      opening: document.body.textContent?.includes("Opening thread") ?? false,
    });
  });
  observer.observe(document.body, { childList: true, subtree: true, characterData: true });
  return {
    seen: () => [...seen],
    [Symbol.dispose]: () => observer.disconnect(),
  };
}

it("a new thread's first send keeps its bubble and composer, never the opening spinner, until the thread's first load", async () => {
  setup();
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  using _paddock = installPaddockApp([paddockAgent(AGENT_ID, "render")], []);
  const router = getRouter(createMemoryHistory({ initialEntries: ["/"] }));
  await router.load();
  // AppRoot brings its own router and i18n.
  await using _app = await render(<AppRoot router={router} />, { router: false, locale: false });
  await vi.waitFor(() => expect(router.state.location.pathname).toMatch(/^\/draft\//));
  await userEvent.click(
    page.getByRole("button", { name: "Working directory: /home/user/workspace" }),
  );
  await userEvent.click(page.getByRole("option", { name: /Browse folder/ }));
  await userEvent.fill(page.getByPlaceholder(/Enter path/), "/home/user/workspace/example/app");
  await userEvent.keyboard("{Control>}{Enter}{/Control}");
  await expect
    .element(
      page.getByRole("button", { name: "Working directory: /home/user/workspace/example/app" }),
    )
    .toBeVisible();
  const draftPath = router.state.location.pathname;
  expect(fake.visits).toEqual([]);
  // As appInit does: drafts also promote as their threads show up in the agent's list.
  using _promotion = {
    [Symbol.dispose]: subscribeDraftThreadPromotion({
      registry: appAtomRegistry,
      threadRefsAtom: environmentThreadShells.threadRefsAtom,
      threadShellAtom: environmentThreadShells.quietThreadShellAtom,
    }),
  };
  await userEvent.click(page.getByText("Ask anything. @ files, $ skills, / commands"));
  await userEvent.keyboard(TEXT);
  using threadView = watchThreadView();

  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(fake.created).toMatchObject({
      agentId: AGENT_ID,
      cwd: "example/app",
      harness: "claude-code",
    }),
  );
  await act(() => Promise.resolve());
  await expect.element(page.getByText(TEXT)).toBeVisible();
  const sessionCreated = threadView.seen().length;
  const editor = composerEditor();
  expect(editor).not.toBeNull();

  // The agent's list reports the session running before the session's own first load arrives.
  listCreatedSession();
  await expect.element(page.getByText(TITLE)).toBeInTheDocument();
  expect(router.state.location.pathname).toBe(draftPath);
  await expect.element(page.getByText(TEXT)).toBeVisible();

  expect(fake.visits).toEqual([]);
  await act(() => fake.firstLoad.resolve());
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${SESSION_ID}`),
  );
  await expect.element(page.getByText(TEXT)).toBeVisible();
  expect(composerEditor()).toBe(editor);
  await vi.waitFor(() => expect(fake.visits).toEqual([SESSION_ID]));
  const seen = threadView.seen();
  expect(seen.filter((state) => !state.composer || state.opening)).toEqual([]);
  expect(seen.slice(sessionCreated).filter((state) => !state.bubble)).toEqual([]);
});

it("only visits the real main session, not a child route", async () => {
  setup();
  using _focus = vi.spyOn(document, "hasFocus").mockReturnValue(true);
  const main = sessionWithHistory("existing", 1);
  const child = {
    id: "child",
    kind: "subagent",
    parentThreadId: "main",
    startedAt: null,
    endedAt: null,
    openTurnId: null,
    state: "completed",
    description: "Inspect documents",
    position: "90",
    error: null,
    model: null,
  };
  const snapshot = { ...main, threads: [child] } as unknown as SessionSnapshot;
  using _paddock = installPaddockApp([paddockAgent(AGENT_ID, "render")], [snapshot]);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/existing~child`] }),
  );
  await router.load();
  await using _app = await render(<AppRoot router={router} />, { router: false, locale: false });
  await expect.element(page.getByText("Inspect documents").first()).toBeVisible();
  expect(fake.visits).toEqual([]);
  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/existing` }));
  await expect.element(page.getByText("Answer 0 for existing.")).toBeVisible();
  await vi.waitFor(() => expect(fake.visits).toEqual(["existing"]));
});
