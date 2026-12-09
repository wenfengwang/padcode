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
export const PADDOCK_MODELS: ReadonlyArray<Model> = [
  { name: "claude-opus-5-5", harness: "claude-code", source: "platform", provider: null },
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
    actor: { type: "user", id: SIGNED_IN.userId, name: null },
    source: null,
    state: "queued",
    queuedAt: stamp,
    acceptedAt: null,
    cancelledAt: null,
    refusedAt: null,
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
      actor: { type: "user", id: SIGNED_IN.userId, name: null },
      source: null,
      state: "accepted",
      queuedAt: stamp,
      acceptedAt: stamp,
      cancelledAt: null,
      refusedAt: null,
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
    continues: null,
    via: null,
    harnessTurnId: null,
    state: "completed",
    stateBasis: "event",
    reason: null,
    killedReason: null,
    unknownReason: null,
    checkedAt: null,
    error: null,
    summary: null,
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
    key: null,
    harness: "claude-code",
    cwd: null,
    metadata: { title: id },
    config: {},
    createdAt: AT,
    deleted: false,
    summary: {
      running: queue.length > 0,
      turnCount: turns,
      lastTurn: null,
      queued: queue.length,
      pendingQuestions: [],
      background: { threads: 0, tasks: 0 },
      lastActivityAt: AT,
    },
    threads: [],
    turns: Array.from({ length: turns }, (_, index) => turn(id, index)),
    earlier: null,
    tasks: [],
    queue: [...queue],
    markers: [],
    cursor: "c",
  } as unknown as SessionSnapshot;
}

function sessionOf({
  threads: _threads,
  turns: _turns,
  earlier: _earlier,
  tasks: _tasks,
  queue: _queue,
  markers: _markers,
  cursor: _cursor,
  ...session
}: SessionSnapshot): Session {
  return session as unknown as Session;
}

function openWatch<T>(updates: ReadonlyArray<T>) {
  return {
    close: () => {},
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

/** A PaddockClient over the installed agents and sessions: watches yield a snapshot, then stay open. */
export function fakePaddockClient(): PaddockClient {
  const sessionsOf = (agentId: string) =>
    installed.sessions.filter((session) => session.agentId === agentId).map(sessionOf);
  return {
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
      sessions: {
        list: () => {
          const data = sessionsOf(agentId);
          return Object.assign(Promise.resolve({ data, nextCursor: null }), {
            async *[Symbol.asyncIterator]() {
              yield* data;
            },
          });
        },
      },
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
      history: async () => ({ turns: [], earlier: null }),
      live: async () => null,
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
