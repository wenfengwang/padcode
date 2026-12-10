import type {
  Agent,
  InputItem,
  Item,
  Model,
  PaddockClient,
  Session,
  SessionSnapshot,
  Turn,
} from "@paddockai/client";
import { EnvironmentId } from "@t3tools/contracts";

import type { Me } from "~/padcodeApi";

export const AGENT_ID = "agt_app";
export const ENVIRONMENT_ID = EnvironmentId.make(AGENT_ID);
export const SIGNED_IN: Me = {
  userId: "user",
  email: "user@example.com",
  projectId: "prj_app",
  paddockBaseUrl: "http://paddock.invalid",
};

/** The models Padcode lists for every harness. */
const PADDOCK_MODELS: ReadonlyArray<Model> = [
  { name: "claude-opus-5-5", harness: "claude-code", provider: "builtin" },
];

const AT = "2026-12-09T10:00:00.000Z";
const stamp = { occurredAt: AT, recordedAt: AT };

export function paddockAgent(id: string, name: string): Agent {
  return {
    id,
    projectId: SIGNED_IN.projectId,
    template: null,
    templateStatus: null,
    metadata: { name },
    sandboxProvider: "builtin",
    sandboxOptions: {},
    idleSleepSeconds: null,
    createdAt: AT,
  } as unknown as Agent;
}

export function queuedInput(id: string, text: string): InputItem {
  return {
    id,
    threadId: "main",
    turnId: null,
    at: stamp,
    position: null,
    kind: "input",
    message: { id, kind: "user.text", text, target: null, reason: null, metadata: {} },
    actor: { kind: "user", id: SIGNED_IN.userId, name: null },
    source: null,
    state: "queued",
    queuedAt: stamp,
    acceptedAt: null,
    queuedDuringTurn: "trn_0",
    steered: false,
    attachments: [],
  } as unknown as InputItem;
}

function turn(sessionId: string, index: number): Turn {
  const id = `trn_${index}`;
  const base = { threadId: "main", turnId: id, at: stamp };
  const items: Item[] = [
    {
      ...base,
      id: `${sessionId}_in_${index}`,
      position: `${index}1`,
      kind: "input",
      message: {
        id: `${sessionId}_in_${index}`,
        kind: "user.text",
        text: `Question ${index}`,
        target: null,
        reason: null,
        metadata: {},
      },
      actor: { kind: "user", id: SIGNED_IN.userId, name: null },
      source: null,
      state: "accepted",
      queuedAt: stamp,
      acceptedAt: stamp,
      queuedDuringTurn: null,
      steered: false,
      attachments: [],
    },
    {
      ...base,
      id: `${sessionId}_answer_${index}`,
      position: `${index}2`,
      kind: "text",
      text: `Answer ${index} for ${sessionId}.`,
      state: "complete",
      phase: null,
      stopReason: null,
    },
  ] as unknown as Item[];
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
    items,
  } as unknown as Turn;
}

/** A finished session on the agent with `turns` question/answer turns ("Answer 0 for <id>.") and the queued inputs. */
export function sessionWithHistory(
  id: string,
  turns: number,
  queue: ReadonlyArray<InputItem> = [],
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
      background: { threads: 0, tasks: 0 },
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
    close: () => {},
    reconnect: () => {},
    async *[Symbol.asyncIterator]() {
      yield* updates;
      await new Promise(() => {});
    },
  };
}

let installed: {
  readonly agents: ReadonlyArray<Agent>;
  readonly sessions: ReadonlyArray<SessionSnapshot>;
} = { agents: [], sessions: [] };

/** The agents Padcode's api lists for the signed-in user. */
export function installedAgents(): ReadonlyArray<Agent> {
  return installed.agents;
}

/**
 * A PaddockClient over the installed agents and sessions: watches yield a snapshot, then stay
 * open; the project session list follows the installed sessions of the agents asked for.
 */
export function fakePaddockClient(): PaddockClient {
  const sessionsOf = (agents: ReadonlyArray<string> | undefined) =>
    installed.sessions
      .filter((session) => agents === undefined || agents.includes(session.agentId))
      .map(sessionOf);
  return {
    sessions: {
      follow: (params: { readonly agents?: ReadonlyArray<string> }) => ({
        sessions: sessionsOf(params.agents),
        loading: false,
        hasMore: false,
        loadingMore: false,
        error: null,
        loadMore: async () => {},
        subscribe: () => () => {},
        reconnect: () => {},
        close: () => {},
      }),
    },
    models: { list: () => ({ all: async () => [...PADDOCK_MODELS] }) },
    agent: (agentId: string) => ({
      watch: () =>
        openWatch([
          {
            kind: "snapshot",
            agent: installed.agents.find((agent) => agent.id === agentId),
            cursor: "c",
          },
          { kind: "synced", cursor: "c" },
        ]),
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
      history: async () => ({ turns: [], items: [], markers: [], nextCursor: null }),
      config: { update: async () => ({}) },
    }),
  } as unknown as PaddockClient;
}

/**
 * Serves `agents` and `sessions` to the app for one test. The app keeps one PaddockClient for the
 * page, so it reads what is installed when it calls.
 */
export function installPaddockApp(
  agents: ReadonlyArray<Agent>,
  sessions: ReadonlyArray<SessionSnapshot>,
): Disposable {
  installed = { agents, sessions };
  return {
    [Symbol.dispose]: () => {
      installed = { agents: [], sessions: [] };
    },
  };
}
