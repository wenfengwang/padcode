import { savePaddockModelPick } from "@t3tools/client-runtime/paddock-session-config";
import { ProviderInstanceId } from "@t3tools/contracts";
import type { InputItem, PaddockClient, SessionSnapshot } from "@paddockai/client";
import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { AppRoot } from "~/AppRoot";
// The route loads ChatView lazily; importing it here keeps its first transform out of the timeout.
import "~/components/ChatView";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import { getRouter } from "~/router";
import {
  AGENT_ID,
  ENVIRONMENT_ID,
  SIGNED_IN,
  installPaddockApp,
  paddockAgent,
  sessionWithHistory,
} from "../../test/paddockApp";
import { render } from "../../test/render";

const session = vi.hoisted(() => ({
  viewer: "",
  sent: [] as Array<{ messageId: string; text: string; metadata?: Record<string, unknown> }>,
  push: (_frames: ReadonlyArray<unknown>) => {},
}));

vi.mock(import("~/padcodeApi"), async (original) => {
  const { SIGNED_IN, installedAgents } = await import("../../test/paddockApp");
  return {
    ...(await original()),
    resolveAuthGateState: async () => ({
      status: "authenticated" as const,
      me: { ...SIGNED_IN, userId: session.viewer },
    }),
    fetchAgents: async () => [...installedAgents()],
  };
});

// The session's watch yields its snapshot, then the frames the test pushes, one batch at a time.
vi.mock(import("~/state/paddockClient"), async () => {
  const { fakePaddockClient } = await import("../../test/paddockApp");
  const base = fakePaddockClient();
  const client = {
    ...base,
    session: (sessionId: string) => {
      const opened = base.session(sessionId);
      return {
        ...opened,
        watch: () => {
          const source = opened.watch()[Symbol.asyncIterator]();
          const waiting: unknown[] = [];
          let wake = () => {};
          session.push = (frames) => {
            waiting.push(...frames);
            wake();
          };
          return {
            close: () => {},
            reconnect: () => {},
            async *[Symbol.asyncIterator]() {
              yield (await source.next()).value;
              yield (await source.next()).value;
              while (true) {
                if (waiting.length === 0) await new Promise<void>((resolve) => (wake = resolve));
                yield* waiting.splice(0);
              }
            },
          };
        },
        send: async (message: (typeof session.sent)[number]) => {
          session.sent.push(message);
          return { messageId: message.messageId };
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

const SESSION_ID = "ses_idle";
const TEXT = "hello while idle";

function sessionFrame(snapshot: SessionSnapshot, summary: { running: boolean; queued: number }) {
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
    ...rest
  } = snapshot;
  return { kind: "session", session: { ...rest, summary: { ...rest.summary, ...summary } } };
}

function inputFrame(
  sent: (typeof session.sent)[number],
  state: "queued" | "accepted",
  turnId: string | null,
  at: string,
) {
  const item = {
    id: sent.messageId,
    threadId: "main",
    turnId,
    at: { occurredAt: at, recordedAt: at },
    position: "90",
    kind: "input",
    message: {
      kind: "user.text",
      text: sent.text,
      target: null,
      reason: null,
      metadata: sent.metadata ?? {},
    },
    actor: { kind: "user", id: SIGNED_IN.userId, name: null },
    state,
    queuedDuringTurn: null,
    attachments: [],
  } as unknown as InputItem;
  return { kind: "item", item };
}

function turnFrame(state: "running" | "completed", at: string) {
  const stamp = { occurredAt: at, recordedAt: at };
  return {
    kind: "turn",
    turn: {
      id: "trn_new",
      threadId: "main",
      generation: 1,
      index: 1,
      origin: "user",
      triggers: null,
      harnessTurnId: null,
      state,
      reason: null,
      error: null,
      stats: null,
      results: [],
      stoppedBy: null,
      startedAt: stamp,
      endedAt: state === "running" ? null : stamp,
      position: "91",
    },
  };
}

function mainThreadFrame(openTurnId: string | null, at: string) {
  return {
    kind: "thread",
    thread: {
      id: "main",
      generation: 1,
      kind: "main",
      parentThreadId: null,
      spawnedBy: null,
      agentType: null,
      description: null,
      prompt: null,
      background: null,
      harnessSessionId: null,
      state: openTurnId === null ? "idle" : "running",
      reason: null,
      startedAt: { occurredAt: at, recordedAt: at },
      endedAt: null,
      openTurnId,
      model: null,
      usage: null,
      totalTokens: null,
      phases: null,
      phase: null,
      result: null,
      error: null,
      plan: null,
      position: "00",
    },
  };
}

/** Records whether the queue control was ever in the page while the frames landed. */
function watchQueueControl() {
  let shown = false;
  const observer = new MutationObserver(() => {
    shown ||= document.querySelector("[data-thread-queue]") !== null;
  });
  observer.observe(document.body, { childList: true, subtree: true });
  return {
    shown: () => shown,
    [Symbol.dispose]: () => observer.disconnect(),
  };
}

function lastUserBubble() {
  const bubbles = document.querySelectorAll(
    '[data-timeline-row-kind="message"][data-message-role="user"]',
  );
  return bubbles[bubbles.length - 1]?.textContent ?? "";
}

it("a message sent to an idle session stays a sent bubble from queued to accepted, never a queued row", async () => {
  session.sent = [];
  session.viewer = SIGNED_IN.userId;
  const snapshot = sessionWithHistory(SESSION_ID, 1);
  const peer = { kind: "user" as const, id: "user-two", name: "Robin@example.org" };
  const first = snapshot.turns[0]!.items[0] as InputItem;
  snapshot.turns[0]!.items[0] = { ...first, actor: peer };
  using _paddock = installPaddockApp([paddockAgent(AGENT_ID, "render")], [snapshot]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${SESSION_ID}`] }),
  );
  await router.load();
  // AppRoot brings its own router and i18n.
  await using _app = await render(<AppRoot router={router} />, { router: false, locale: false });
  await expect.element(page.getByText(`Answer 0 for ${SESSION_ID}.`)).toBeVisible();
  expect(page.getByRole("heading", { name: "Robin" }).elements()).toHaveLength(1);
  await expect.element(page.getByText("Robin", { exact: true }).first()).toBeVisible();
  expect(lastUserBubble()).not.toContain("@example.org");
  using queueControl = watchQueueControl();

  await userEvent.click(page.getByText("Ask anything. @ files, $ skills, / commands"));
  await userEvent.keyboard(TEXT);
  const pending = Promise.withResolvers<void>();
  const update = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue({});
  const client = { session: () => ({ config: { update } }) } as unknown as PaddockClient;
  const pick = { instanceId: ProviderInstanceId.make(snapshot.harness), model: "new-model" };
  const model = savePaddockModelPick(client, SESSION_ID, pick, "model");
  const effort = savePaddockModelPick(
    client,
    SESSION_ID,
    { ...pick, options: [{ id: "effort", value: "max" }] },
    "effort",
  );
  await userEvent.keyboard("{Enter}");
  pending.reject(new Error("model refused"));
  await expect(model).rejects.toThrow("model refused");
  await effort;
  await expect.element(page.getByText("Message not sent")).toBeVisible();
  expect(session.sent).toHaveLength(0);
  await savePaddockModelPick(client, SESSION_ID, pick, "model");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(session.sent).toHaveLength(1));
  const sent = session.sent[0]!;
  await expect.element(page.getByText(TEXT)).toBeVisible();
  expect(lastUserBubble()).toContain(TEXT);
  expect(lastUserBubble()).toContain("You");

  // Paddock logs the message while no turn runs: queued, taken by no turn yet.
  session.push([
    inputFrame(sent, "queued", null, "2026-12-09T10:05:00.000Z"),
    sessionFrame(snapshot, { running: false, queued: 1 }),
  ]);
  await expect.element(page.getByRole("button", { name: "Stop generation" })).toBeVisible();
  expect(lastUserBubble()).toContain(TEXT);
  // The turn opens a moment before its accepted input arrives.
  session.push([
    turnFrame("running", "2026-12-09T10:05:01.000Z"),
    mainThreadFrame("trn_new", "2026-12-09T10:05:01.000Z"),
    sessionFrame(snapshot, { running: true, queued: 1 }),
  ]);
  await expect.element(page.getByText("Working...")).toBeVisible();
  expect(lastUserBubble()).toContain(TEXT);
  session.push([
    inputFrame(sent, "accepted", "trn_new", "2026-12-09T10:05:01.000Z"),
    sessionFrame(snapshot, { running: true, queued: 0 }),
  ]);
  session.push([
    {
      kind: "item",
      item: {
        id: "txt_answer",
        threadId: "main",
        turnId: "trn_new",
        at: { occurredAt: "2026-12-09T10:05:02.000Z", recordedAt: "2026-12-09T10:05:02.000Z" },
        position: "92",
        kind: "text",
        text: "Answered while idle.",
        state: "complete",
        phase: null,
        stopReason: null,
      },
    },
    turnFrame("completed", "2026-12-09T10:05:03.000Z"),
    mainThreadFrame(null, "2026-12-09T10:05:01.000Z"),
    sessionFrame(snapshot, { running: false, queued: 0 }),
  ]);
  await expect.element(page.getByText("Answered while idle.")).toBeVisible();
  await expect
    .element(page.getByRole("button", { name: "Stop generation" }))
    .not.toBeInTheDocument();

  expect(lastUserBubble()).toContain(TEXT);
  expect(page.getByText(TEXT).elements()).toHaveLength(1);
  expect(queueControl.shown()).toBe(false);
  expect(lastUserBubble()).toContain("You");

  const next = inputFrame(
    { messageId: "other", text: "One more question" },
    "queued",
    null,
    "2026-12-09T10:05:04.000Z",
  );
  session.push([{ ...next, item: { ...next.item, position: "93", actor: peer } }]);
  await expect.element(page.getByText("One more question")).toBeVisible();
  expect(lastUserBubble()).toContain("Robin");
  expect(lastUserBubble()).not.toContain("You");

  session.viewer = peer.id;
  await router.invalidate();
  await vi.waitFor(() => expect(lastUserBubble()).toContain("You"));
  expect(page.getByRole("heading", { name: "Robin" }).elements()).toHaveLength(0);
  expect(page.getByRole("heading", { name: "You", exact: true }).elements()).toHaveLength(2);
});
