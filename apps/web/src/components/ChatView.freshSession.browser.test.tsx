import { PaddockConnectionError, PaddockError } from "@paddockai/client";
import { createMemoryHistory } from "@tanstack/react-router";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { useComposerDraftStore } from "~/composerDraftStore";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  AGENT_ID,
  ENVIRONMENT_ID,
  installPaddockApp,
  paddockAgent,
  sessionWithHistory,
} from "../../test/paddockApp";
import { act, render } from "../../test/render";

const creates = vi.hoisted(() => ({
  reads: 0,
  readFailures: [] as unknown[],
  requests: [] as Array<Record<string, unknown>>,
  settle: null as null | { resolve: (value: unknown) => void; reject: (error: unknown) => void },
}));

vi.mock(import("~/padcodeApi"), async (original) => {
  const { SIGNED_IN, installedAgents } = await import("../../test/paddockApp");
  return {
    ...(await original()),
    resolveAuthGateState: async () => ({ status: "authenticated" as const, me: SIGNED_IN }),
    fetchAgents: async () => [...installedAgents()],
  };
});

vi.mock(import("~/state/paddockClient"), async () => {
  const { fakePaddockClient } = await import("../../test/paddockApp");
  const base = fakePaddockClient();
  const layer = {
    model: null,
    smallModel: null,
    effort: null,
    speed: null,
    permissionMode: null,
    rules: null,
    env: {},
    mcpServers: [],
    plugins: [],
    marketplaces: [],
    skills: [],
    askUserTimeout: null,
  };
  const client = {
    ...base,
    session: (sessionId: string) => {
      const session = base.session(sessionId);
      const get = async () => {
        creates.reads += 1;
        const failure = creates.readFailures.shift();
        if (failure !== undefined) throw failure;
        return {
          template: null,
          agent: { ...layer, effort: "high" },
          session: { ...layer, model: "claude-opus-5-5" },
          merged: { ...layer, model: "claude-opus-5-5", effort: "high" },
        };
      };
      return { ...session, config: { ...session.config, get } };
    },
    agent: (agentId: string) => {
      const agent = base.agent(agentId);
      return {
        ...agent,
        sessions: {
          ...agent.sessions,
          create: (request: Record<string, unknown>) => {
            creates.requests.push(request);
            const { promise, resolve, reject } = Promise.withResolvers<never>();
            creates.settle = { resolve: (value) => resolve(value as never), reject };
            return promise;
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

function setup() {
  creates.reads = 0;
  creates.readFailures = [];
  creates.requests = [];
  creates.settle = null;
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
}

async function renderApp(path: string) {
  const router = getRouter(createMemoryHistory({ initialEntries: [path] }));
  await router.load();
  // AppRoot brings its own router and i18n.
  const app = await render(<AppRoot router={router} />, { router: false, locale: false });
  return { router, app };
}

const banner = () => page.getByText("Your next message starts a fresh session");

async function clearAndSend(sessionId: string, text: string) {
  await clearAndType(sessionId, text);
  await vi.waitFor(() => expect(creates.settle).not.toBeNull());
}

async function clearAndType(sessionId: string, text: string) {
  await expect.element(page.getByText(`Answer 0 for ${sessionId}.`)).toBeVisible();
  await userEvent.click(page.getByText("Ask anything. @ files, $ skills, / commands"));
  await userEvent.keyboard("/clear");
  await userEvent.keyboard("{Enter}");
  await expect.element(banner()).toBeVisible();
  await userEvent.keyboard(text);
  await userEvent.keyboard("{Enter}");
}

it("a /clear send stays with its thread while another thread is open, and its success leaves that thread on screen", async () => {
  setup();
  using _paddock = installPaddockApp(
    [paddockAgent(AGENT_ID, "render")],
    [sessionWithHistory("ses_from", 1), sessionWithHistory("ses_other", 1)],
  );
  const { router, app } = await renderApp(`/${ENVIRONMENT_ID}/ses_from`);
  await using _app = app;
  await clearAndSend("ses_from", "Start over here");
  expect(creates.requests[0]).toMatchObject({
    metadata: { clearedFrom: "ses_from" },
    message: { text: "Start over here" },
  });
  expect(creates.requests[0]!.config).toEqual({ model: "claude-opus-5-5" });
  expect(creates.requests[0]!.externalId).toBe(
    (creates.requests[0]!.message as { messageId: string }).messageId,
  );
  await expect.element(page.getByText("Start over here")).toBeVisible();

  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/ses_other` }));
  await expect.element(page.getByText("Answer 0 for ses_other.")).toBeVisible();
  await expect.element(banner()).not.toBeInTheDocument();
  await expect.element(page.getByText("Start over here")).not.toBeInTheDocument();

  creates.settle!.resolve({ session: { id: "ses_fresh" }, created: true, messageId: "msg_fresh" });
  await act(() => Promise.resolve());
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/ses_other`);

  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/ses_from` }));
  await expect.element(page.getByText("Answer 0 for ses_from.")).toBeVisible();
  await expect.element(banner()).not.toBeInTheDocument();
});

it("a /clear send Paddock refuses while another thread is open puts its text back in its own thread", async () => {
  setup();
  using _paddock = installPaddockApp(
    [paddockAgent(AGENT_ID, "render")],
    [sessionWithHistory("ses_refused", 1), sessionWithHistory("ses_elsewhere", 1)],
  );
  const { router, app } = await renderApp(`/${ENVIRONMENT_ID}/ses_refused`);
  await using _app = app;
  await clearAndSend("ses_refused", "Try this again");

  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/ses_elsewhere` }));
  await expect.element(page.getByText("Answer 0 for ses_elsewhere.")).toBeVisible();
  creates.settle!.reject(
    new PaddockError({ status: 400, code: "invalid_request", message: "bad cwd", reason: null }),
  );
  await expect.element(page.getByText("Message not sent").first()).toBeVisible();
  const elsewhere = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("ses_elsewhere"));
  expect(useComposerDraftStore.getState().getComposerDraft(elsewhere)?.prompt ?? "").toBe("");

  await act(() => router.navigate({ to: `/${ENVIRONMENT_ID}/ses_refused` }));
  await expect.element(page.getByText("Answer 0 for ses_refused.")).toBeVisible();
  await expect.element(banner()).toBeVisible();
  const refused = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("ses_refused"));
  expect(useComposerDraftStore.getState().getComposerDraft(refused)?.prompt).toBe("Try this again");
});

it("a /clear send whose layer read Paddock refuses creates nothing and puts the text back", async () => {
  setup();
  creates.readFailures = [
    new PaddockError({ status: 404, code: "not_found", message: "no such session", reason: null }),
  ];
  using _paddock = installPaddockApp(
    [paddockAgent(AGENT_ID, "render")],
    [sessionWithHistory("ses_unread", 1)],
  );
  const { app } = await renderApp(`/${ENVIRONMENT_ID}/ses_unread`);
  await using _app = app;
  await clearAndType("ses_unread", "Read refused");

  await expect.element(page.getByText("Message not sent").first()).toBeVisible();
  expect(creates.requests).toHaveLength(0);
  await expect.element(banner()).toBeVisible();
  const unread = scopeThreadRef(ENVIRONMENT_ID, ThreadId.make("ses_unread"));
  expect(useComposerDraftStore.getState().getComposerDraft(unread)?.prompt).toBe("Read refused");
});

it("Retry after a dropped /clear create replays the same create without reading the layer again", async () => {
  setup();
  using _paddock = installPaddockApp(
    [paddockAgent(AGENT_ID, "render")],
    [sessionWithHistory("ses_dropped", 1)],
  );
  const { app } = await renderApp(`/${ENVIRONMENT_ID}/ses_dropped`);
  await using _app = app;
  await clearAndSend("ses_dropped", "Send it once");
  creates.settle!.reject(new PaddockConnectionError("dropped"));
  await expect.element(page.getByText("Message not confirmed").first()).toBeVisible();
  await expect
    .element(
      page
        .getByText("Send again to retry. If it already went through, it won't be sent twice.")
        .first(),
    )
    .toBeVisible();
  await expect.element(page.getByText("Message not sent")).not.toBeInTheDocument();

  await userEvent.click(page.getByRole("button", { name: "Retry" }));
  await vi.waitFor(() => expect(creates.requests).toHaveLength(2));
  expect(creates.requests[1]).toBe(creates.requests[0]);
  expect(creates.requests[1]!.externalId).toBe(
    (creates.requests[0]!.message as { messageId: string }).messageId,
  );
  expect(creates.reads).toBe(1);
});
