import type { Item, Model, PaddockClient, Session, SessionSnapshot, Turn } from "@paddockai/client";
import type { ListedAgent } from "@t3tools/client-runtime/agents/directory";
import type { PaddockInputItem } from "@t3tools/client-runtime/paddock-timeline";
import { paddockTestModel } from "@t3tools/client-runtime/testing/paddock-model";
import { EnvironmentId } from "@t3tools/contracts";

import type { Me } from "~/padcodeApi";
import * as Effect from "effect/Effect";
import { AtomRegistry } from "effect/reactivity";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { activatePadcodeAccount } from "~/state/padcodeAuth";

export const AGENT_ID = "agt_app";
export const ENVIRONMENT_ID = EnvironmentId.make(AGENT_ID);
export const SIGNED_IN: Me = {
  userId: "user",
  email: "user@example.com",
  projectId: "prj_app",
  paddockBaseUrl: "http://paddock.invalid",
};

export function installPadcodeAccount(me: Me = SIGNED_IN): Disposable {
  activatePadcodeAccount({ status: "authenticated", me });
  return { [Symbol.dispose]: () => activatePadcodeAccount(null) };
}

/** For components mounted without the signed-in shell, wait for the real directory before acting. */
export async function installAgentDirectory() {
  const { agentDirectoryAtom } = await import("~/state/agents");
  using resources = new DisposableStack();
  resources.use(installPadcodeAccount());
  resources.defer(appAtomRegistry.mount(agentDirectoryAtom));
  await Effect.runPromise(
    AtomRegistry.getResult(appAtomRegistry, agentDirectoryAtom, { suspendOnWaiting: true }),
  );
  return resources.move();
}

/** The models Padcode lists for every harness. */
const PADDOCK_MODELS: ReadonlyArray<Model> = [paddockTestModel("claude-opus-5-5", "anthropic")];

const AT = "2026-12-09T10:00:00.000Z";
const stamp = { occurredAt: AT, recordedAt: AT };

export function paddockAgent(id: string, name: string): ListedAgent {
  return {
    id,
    role: "owner",
    projectId: SIGNED_IN.projectId,
    template: null,
    templateStatus: null,
    metadata: { name },
    sandboxProvider: "local",
    sandboxOptions: {},
    createdAt: AT,
    sandbox: { state: "awake" },
    grants: ["sessions:manage", "files:read", "files:write", "terminal", "usage:read"],
  } as unknown as ListedAgent;
}

const sender = { kind: "user", id: SIGNED_IN.userId, name: null } as const;

function said(id: string, text: string) {
  return { id, text, replyTo: null, metadata: {} };
}

export function queuedInput(id: string, text: string): PaddockInputItem {
  return {
    id,
    threadId: "main",
    turnId: null,
    at: stamp,
    position: "9",
    message: { ...said(id, text), kind: "user.text" },
    actor: sender,
    state: "queued",
    queuedDuringTurn: "trn_0",
  };
}

function turn(sessionId: string, index: number): Turn {
  const id = `trn_${index}`;
  const base = { threadId: "main", turnId: id, at: stamp };
  const question = `${sessionId}_in_${index}`;
  const answer = `${sessionId}_answer_${index}`;
  const items: Item[] = [
    {
      ...base,
      id: question,
      position: `${index}1`,
      message: { ...said(question, `Question ${index}`), kind: "user.text" },
      actor: sender,
      state: "accepted",
    },
    {
      ...base,
      id: answer,
      position: `${index}2`,
      message: {
        ...said(answer, `Answer ${index} for ${sessionId}.`),
        kind: "assistant.text",
        phase: null,
      },
      state: "complete",
    },
  ];
  return {
    id,
    threadId: "main",
    generation: 1,
    index,
    origin: "user",
    triggers: null,
    harnessTurnId: null,
    state: "completed",
    reason: null,
    error: null,
    stats: null,
    results: [],
    stoppedBy: null,
    startedAt: stamp,
    endedAt: stamp,
    position: `${index}0`,
    modelMessageStops: {},
    items,
  };
}

/** A finished session on the agent with `turns` question/answer turns ("Answer 0 for <id>.") and the queued inputs. */
export function sessionWithHistory(
  id: string,
  turns: number,
  queue: ReadonlyArray<PaddockInputItem> = [],
): SessionSnapshot {
  return {
    id,
    agentId: AGENT_ID,
    externalId: null,
    harness: "claude-code",
    cwd: null,
    metadata: { title: id },
    config: {},
    createdAt: AT,
    deleted: false,
    summary: {
      running: queue.length > 0,
      lastTurn: null,
      queued: queue.length,
      pendingQuestions: [],
      background: [],
      turns: 0,
      turnsDurationMs: 0,
      lastActivityAt: AT,
    },
    threads: [],
    turns: Array.from({ length: turns }, (_, index) => turn(id, index)),
    nextCursor: null,
    items: [],
    tasks: [],
    queue: [...queue],
    markers: [],
    cursor: "c",
    live: null,
  } as unknown as SessionSnapshot;
}

function sessionOf({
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
}: SessionSnapshot): Session {
  return session as unknown as Session;
}

function openWatch<T>(updates: ReadonlyArray<T>) {
  return {
    state: "open",
    close: () => {},
    reconnect: () => {},
    async *[Symbol.asyncIterator]() {
      yield* updates;
      await new Promise(() => {});
    },
  };
}

let installed: {
  readonly agents: ReadonlyArray<ListedAgent>;
  readonly sessions: ReadonlyArray<SessionSnapshot>;
} = { agents: [], sessions: [] };

/** The agents Padcode's api lists for the signed-in user. */
export function installedAgents(): ReadonlyArray<ListedAgent> {
  return installed.agents;
}

/**
 * A PaddockClient over the installed agents and sessions: watches yield a snapshot, then stay
 * open; an agent's session list follows the installed sessions of that agent.
 */
export function fakePaddockClient(): PaddockClient {
  return {
    agent: (agentId: string) => ({
      session: (sessionId: string) => ({
        get: async () => {
          const snapshot = installed.sessions.find(
            (entry) => entry.agentId === agentId && entry.id === sessionId,
          );
          if (!snapshot) throw new Error("Session not found on this server");
          return sessionOf(snapshot);
        },
      }),
      sessions: {
        follow: () =>
          openWatch([
            {
              kind: "list",
              sessions: installed.sessions
                .filter((session) => session.agentId === agentId)
                .map(sessionOf),
              hasMore: false,
            },
          ]),
      },
      models: () => ({ all: async () => [...PADDOCK_MODELS] }),
      harnesses: async () => ({
        harnesses: [{ harness: "claude-code", commands: [], subagents: null, checkedAt: null }],
      }),
    }),
    session: (sessionId: string) => ({
      watch: () => {
        const snapshot = installed.sessions.find((session) => session.id === sessionId);
        return openWatch(
          snapshot === undefined
            ? []
            : [
                { kind: "snapshot", session: snapshot, cursor: "c" },
                { kind: "synced", cursor: "c" },
              ],
        );
      },
      history: async () => ({
        turns: [],
        items: [],
        markers: [],
        threads: [],
        tasks: [],
        nextCursor: null,
      }),
      threads: async () => ({ data: [], nextCursor: null }),
      tasks: async () => ({ data: [], nextCursor: null }),
      config: { update: async () => ({}) },
    }),
  } as unknown as PaddockClient;
}

/**
 * Serves `agents` and `sessions` to the app for one test. The app keeps one PaddockClient for the
 * page, so it reads what is installed when it calls.
 */
export function installPaddockApp(
  agents: ReadonlyArray<ListedAgent>,
  sessions: ReadonlyArray<SessionSnapshot>,
): Disposable {
  installed = { agents, sessions };
  const account = installPadcodeAccount();
  return {
    [Symbol.dispose]: () => {
      installed = { agents: [], sessions: [] };
      account[Symbol.dispose]();
    },
  };
}
