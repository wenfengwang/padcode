import type { ExecRequest, ExecResult } from "@paddockai/client";
import {
  EnvironmentId,
  IssueTrackerKind,
  type IssueListResult,
  ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

import type { MergedIssueList } from "./issues.ts";
import {
  createPaddockIssueAtoms,
  dedupeAgentGitHubScopes,
  type IssueTrackerAtoms,
} from "./paddockIssueAtoms.ts";
import { createAgentDirectory, type ListedAgent } from "../agents/directory.ts";
import { createPaddockSandboxActivity } from "./paddockSandbox.ts";
import { freshIssueKey } from "../issueList.ts";

const github = IssueTrackerKind.make("github");
const jira = IssueTrackerKind.make("jira");
const ref = (tracker: IssueTrackerKind) => ({
  projectId: ProjectId.make("p"),
  tracker,
  scope: "acme/widgets",
  key: "7",
});
const agent = EnvironmentId.make("agt_1");
const otherAgent = EnvironmentId.make("agt_2");
const t3 = EnvironmentId.make("env-t3");

const issueRow = {
  __typename: "Issue",
  number: 7,
  title: "Issue 7",
  url: "https://github.com/acme/widgets/issues/7",
  repository: { nameWithOwner: "acme/widgets" },
  state: "OPEN",
  stateReason: null,
  createdAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-02-01T00:00:00Z",
  closedAt: null,
  author: null,
  assignees: { nodes: [] },
  labels: { nodes: [] },
  comments: { totalCount: 0 },
};

const detailAnswer = {
  data: {
    viewer: { login: "octo" },
    repository: {
      viewerPermission: "WRITE",
      issue: {
        ...issueRow,
        updatedAt: "2026-03-01T00:00:00Z",
        body: "Body",
        viewerCanUpdate: true,
        viewerCanClose: true,
        viewerCanReopen: false,
        reactionGroups: [],
        comments: {
          totalCount: 1,
          pageInfo: { hasPreviousPage: false, startCursor: null },
          nodes: [],
        },
        closedByPullRequestsReferences: { nodes: [] },
        timelineItems: { nodes: [] },
      },
    },
  },
};

const newerDetailAnswer = {
  data: {
    ...detailAnswer.data,
    repository: {
      ...detailAnswer.data.repository,
      issue: { ...detailAnswer.data.repository.issue, updatedAt: "2026-04-01T00:00:00Z" },
    },
  },
};

const searchAnswer = {
  data: {
    viewer: { login: "octo" },
    search: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [issueRow] },
  },
};

const awake = async () => ({ sandbox: { state: "awake" } });

function setup(sandboxState: () => Promise<{ sandbox: { state: string } }> = awake) {
  const execCalls: Array<ReadonlyArray<string>> = [];
  const execsBy: Array<EnvironmentId> = [];
  const trackerCalls: string[] = [];
  const query = (name: string) => () => Atom.make(AsyncResult.success(`tracker:${name}`));
  const command = (name: string) => ({
    label: name,
    run: () =>
      Effect.sync(() => {
        trackerCalls.push(name);
      }),
    permissionAtom: () => Atom.make(false),
  });
  const tracker = {
    detail: query("detail"),
    list: query("list"),
    templates: query("templates"),
    candidates: query("candidates"),
    linkedThreads: query("linkedThreads"),
    refreshList: () => {},
    oweDetailRefresh: () => {},
    listPage: command("listPage"),
    comments: command("comments"),
    create: command("create"),
    comment: command("comment"),
    update: command("update"),
    setState: command("setState"),
    react: command("react"),
  } as unknown as IssueTrackerAtoms;
  const listedState = sandboxState === awake ? "awake" : "sleeping";
  const sandbox = createPaddockSandboxActivity({
    readAgents: async () => {
      const answer = (await sandboxState()) as { sandbox: { state: "awake" | "sleeping" } };
      return [agent, otherAgent].map((id) => ({ ...answer, id }));
    },
  });
  const listed = {
    agents: [
      { id: "agt_1", metadata: {}, grants: [], sandbox: { state: listedState } },
      {
        id: "agt_2",
        metadata: { name: " Second " },
        grants: [],
        sandbox: { state: listedState },
      },
    ] as unknown as ReadonlyArray<ListedAgent>,
    failing: false,
  };
  const held = new Map<EnvironmentId, Promise<void>>();
  const userAtom = Atom.make<string | null | undefined>("user-1");
  const agents = createAgentDirectory({
    fetchAgents: async () => {
      if (listed.failing) throw new Error("Paddock is down");
      return listed.agents;
    },
    toError: (cause) => (cause instanceof Error ? cause : new Error(String(cause))),
    sandbox,
    userIdAtom: userAtom,
    label: "test-agents",
  });
  const issues = createPaddockIssueAtoms({
    tracker,
    directory: agents,
    exec:
      (environmentId) =>
      async (request: ExecRequest): Promise<ExecResult> => {
        execCalls.push(request.command);
        execsBy.push(environmentId);
        const query = request.stdin ? (JSON.parse(request.stdin) as { query?: string }).query : "";
        if (query?.includes("IssueDetail")) await held.get(environmentId);
        return {
          exitCode: 0,
          signal: null,
          stdout:
            request.command[0] === "sh"
              ? environmentId === otherAgent
                ? ""
                : "https://github.com/acme/widgets.git\n"
              : JSON.stringify(
                  query?.includes("IssueSearch")
                    ? searchAnswer
                    : query?.includes("IssueDetail")
                      ? environmentId === otherAgent
                        ? newerDetailAnswer
                        : detailAnswer
                      : {
                          data: {
                            repository: { issue: { id: "I_7", state: "OPEN", stateReason: null } },
                            node: null,
                          },
                        },
                ),
          stderr: "",
          truncated: false,
          durationMs: 0,
        };
      },
    sandbox,
    canWrite: (environmentId) => Atom.make(environmentId === agent),
    serverConfigsAtom: Atom.make(
      new Map([
        [t3, { environment: { capabilities: { issues: true } } } as never],
        [agent, { environment: { capabilities: { issues: true } } } as never],
        [otherAgent, { environment: { capabilities: {} } } as never],
      ]),
    ),
    formatError: () => "failed",
  });
  const loaded = Effect.gen(function* () {
    const registry = AtomRegistry.make();
    registry.mount(agents.agentDirectoryAtom);
    yield* AtomRegistry.getResult(registry, agents.agentDirectoryAtom, { suspendOnWaiting: true });
    return registry;
  });
  return {
    issues,
    agents,
    listed,
    held,
    userAtom,
    loaded,
    sandbox,
    execCalls,
    execsBy,
    trackerCalls,
  };
}

const listing = { state: "open", involvement: "all", limit: 50 } as const;

const settled = <A, E>(
  registry: AtomRegistry.AtomRegistry,
  atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* AtomRegistry.mount(registry, atom);
      return yield* AtomRegistry.getResult(registry, atom, { suspendOnWaiting: true });
    }),
  );

describe("issue routing", () => {
  it.effect("sends a GitHub issue in a tracker environment to the tracker", () =>
    Effect.gen(function* () {
      const { issues, loaded } = setup();
      const registry = yield* loaded;
      const value = registry.get(
        issues.issueEnvironment.detail({ environmentId: t3, input: ref(github) }),
      );
      expect(AsyncResult.getOrElse(value, () => null)).toBe("tracker:detail");
    }),
  );

  it.effect("sends a Jira issue in an agent environment to the tracker", () =>
    Effect.gen(function* () {
      const { issues, loaded, trackerCalls } = setup();
      const registry = yield* loaded;
      const value = registry.get(
        issues.issueEnvironment.detail({ environmentId: agent, input: ref(jira) }),
      );
      expect(AsyncResult.getOrElse(value, () => null)).toBe("tracker:detail");
      yield* issues.issueEnvironment.react.run(registry, {
        environmentId: agent,
        input: { ...ref(jira), content: "heart", reacted: true },
      });
      expect(trackerCalls).toEqual(["react"]);
    }),
  );

  it.effect("sends a GitHub issue in an agent environment to gh", () =>
    Effect.gen(function* () {
      const { issues, loaded, execCalls, trackerCalls } = setup();
      const registry = yield* loaded;
      const linked = registry.get(
        issues.issueEnvironment.linkedThreads({
          environmentId: agent,
          input: { tracker: github, host: "github.com", scope: "acme/widgets", key: "7" },
        }),
      );
      expect(AsyncResult.getOrElse(linked, () => null)).toEqual({ threads: [] });
      yield* issues.issueEnvironment.react.run(registry, {
        environmentId: agent,
        input: { ...ref(github), content: "heart", reacted: true },
      });
      expect(trackerCalls).toEqual([]);
      expect(execCalls[0]?.slice(0, 2)).toEqual(["gh", "api"]);
    }),
  );

  it.effect("lists an agent's issues from the repositories in its workspace", () =>
    Effect.gen(function* () {
      const { issues, execCalls, trackerCalls } = setup();
      const registry = AtomRegistry.make();
      const list = yield* settled(
        registry,
        issues.issueEnvironment.list({ environmentId: agent, input: listing }),
      );
      expect(list.entries.map((entry) => [entry.scope, entry.key])).toEqual([
        ["acme/widgets", "7"],
      ]);
      expect(execCalls.map((command) => command[0])).toEqual(["sh", "gh"]);
      expect(trackerCalls).toEqual([]);
    }),
  );

  it.effect("rereads the lists of the agent written to after a change, not after a reaction", () =>
    Effect.gen(function* () {
      const { issues, execsBy } = setup();
      const registry = AtomRegistry.make();
      const lists = [agent, otherAgent].map((environmentId) =>
        issues.issueEnvironment.list({ environmentId, input: listing }),
      );
      for (const list of lists) yield* settled(registry, list);
      const reads = (environmentId: EnvironmentId) =>
        execsBy.filter((id) => id === environmentId).length;
      const before = { agent: reads(agent), other: reads(otherAgent) };
      const target = { environmentId: agent, input: ref(github) };
      yield* issues.issueEnvironment.react.run(registry, {
        ...target,
        input: { ...target.input, content: "heart", reacted: true },
      });
      const afterReaction = reads(agent);
      for (const list of lists) yield* settled(registry, list);
      expect(reads(agent)).toBe(afterReaction);
      yield* issues.issueEnvironment.comment.run(registry, {
        ...target,
        input: { ...target.input, body: "Fixed." },
      });
      const afterComment = reads(agent);
      for (const list of lists) yield* settled(registry, list);
      expect(reads(agent)).toBe(afterComment + 1);
      expect(reads(otherAgent)).toBe(before.other);
    }),
  );

  it.effect(
    "reads a page for Load more as a user action, and rereads one only once the sandbox is awake",
    () =>
      Effect.gen(function* () {
        const { issues, sandbox, execCalls } = setup(async () => ({
          sandbox: { state: "sleeping" },
        }));
        const registry = AtomRegistry.make();
        const acted = vi.spyOn(sandbox, "userAction");
        const page = (cursor: string) => ({
          environmentId: agent,
          input: { ...listing, cursors: { "github.com acme/widgets": cursor } },
        });
        const reread = yield* Effect.forkChild(
          issues.issueEnvironment.rereadPage.run(registry, page("c1")),
          { startImmediately: true },
        );
        yield* Effect.promise(() => expect.poll(() => sandbox.status(agent).state).toBe("asleep"));
        yield* Effect.promise(() => Promise.resolve());
        expect(execCalls).toEqual([]);
        expect(acted).not.toHaveBeenCalled();
        yield* issues.issueEnvironment.listPage.run(registry, page("c2"));
        expect(acted).toHaveBeenCalledWith(agent);
        yield* Fiber.join(reread);
        expect(execCalls.map((command) => command[0])).toEqual(["gh", "gh"]);
      }),
  );

  it.effect(
    "keeps what a newer read of an issue says for the list rows while its agent is listed",
    () =>
      Effect.gen(function* () {
        const { issues, agents, listed, userAtom, loaded } = setup();
        const registry = yield* loaded;
        const unmount = registry.mount(issues.freshIssuesAtom);
        const read = (environmentId: EnvironmentId) =>
          settled(registry, issues.issueEnvironment.detail({ environmentId, input: ref(github) }));
        const detail = yield* read(agent);
        const key = freshIssueKey(detail);
        expect(registry.get(issues.freshIssuesAtom).get(key)).toEqual({
          title: "Issue 7",
          state: { category: "open", name: "Open" },
          closedAt: null,
          updatedAt: "2026-03-01T00:00:00Z",
          assignees: [],
          labels: [],
          commentCount: 1,
        });
        listed.agents = listed.agents.filter((entry) => entry.id !== agent);
        agents.refreshAgentDirectory(registry);
        yield* AtomRegistry.getResult(registry, agents.agentDirectoryAtom, {
          suspendOnWaiting: true,
        });
        expect(registry.get(issues.freshIssuesAtom).size).toBe(0);
        yield* read(otherAgent);
        expect(registry.get(issues.freshIssuesAtom).get(key)?.commentCount).toBe(1);
        registry.set(userAtom, null);
        expect(registry.get(issues.freshIssuesAtom).size).toBe(0);
        unmount();
      }),
  );

  it.effect("keeps a listed agent's read when an agent that has left answers later", () =>
    Effect.gen(function* () {
      const { issues, agents, listed, held, sandbox, execsBy, loaded } = setup();
      const registry = yield* loaded;
      const unmount = registry.mount(issues.freshIssuesAtom);
      const detail = yield* settled(
        registry,
        issues.issueEnvironment.detail({ environmentId: agent, input: ref(github) }),
      );
      const key = freshIssueKey(detail);
      const release = Promise.withResolvers<void>();
      held.set(otherAgent, release.promise);
      const kept = vi.spyOn(sandbox, "keepValue");
      const unmountLate = registry.mount(
        issues.issueEnvironment.detail({ environmentId: otherAgent, input: ref(github) }),
      );
      yield* Effect.promise(() => expect.poll(() => execsBy.includes(otherAgent)).toBe(true));
      listed.agents = listed.agents.filter((entry) => entry.id !== otherAgent);
      agents.refreshAgentDirectory(registry);
      yield* AtomRegistry.getResult(registry, agents.agentDirectoryAtom, {
        suspendOnWaiting: true,
      });
      release.resolve();
      yield* Effect.promise(() =>
        expect
          .poll(() => kept.mock.calls.some(([read]) => read.includes(`detail:["${otherAgent}"`)))
          .toBe(true),
      );
      expect(registry.get(issues.freshIssuesAtom).get(key)?.updatedAt).toBe("2026-03-01T00:00:00Z");
      unmountLate();
      unmount();
    }),
  );

  it.effect("routes every environment once the agent list has failed to load", () =>
    Effect.gen(function* () {
      const { issues, agents, listed, trackerCalls } = setup();
      listed.failing = true;
      const registry = AtomRegistry.make();
      registry.mount(agents.agentDirectoryAtom);
      yield* Effect.flip(AtomRegistry.getResult(registry, agents.agentDirectoryAtom, {}));
      const value = registry.get(
        issues.issueEnvironment.detail({ environmentId: t3, input: ref(github) }),
      );
      expect(AsyncResult.getOrElse(value, () => null)).toBe("tracker:detail");
      yield* issues.issueEnvironment.react.run(registry, {
        environmentId: t3,
        input: { ...ref(github), content: "heart", reacted: true },
      });
      expect(trackerCalls).toEqual(["react"]);
    }),
  );

  it.effect("names the agent in the list when its workspace has no GitHub repository", () =>
    Effect.gen(function* () {
      const { issues, loaded } = setup();
      const registry = yield* loaded;
      const list = yield* settled(
        registry,
        issues.issueEnvironment.list({ environmentId: otherAgent, input: listing }),
      );
      expect(list.errors.map((error) => error.projectTitle)).toEqual(["Second"]);
    }),
  );

  it.effect("knows which environments serve issues, and which trackers an agent's do", () =>
    Effect.gen(function* () {
      const { issues, agents, loaded } = setup();
      const registry = yield* loaded;
      const unmount = registry.mount(issues.servesIssuesAtom);
      const servesIssues = registry.get(issues.servesIssuesAtom);
      expect(servesIssues(t3)).toBe(true);
      expect(servesIssues(t3, jira)).toBe(true);
      expect(servesIssues(agent)).toBe(true);
      expect(servesIssues(agent, github)).toBe(true);
      expect(servesIssues(agent, jira)).toBe(false);
      expect(servesIssues(otherAgent)).toBe(false);
      expect(servesIssues(EnvironmentId.make("env-old"))).toBe(false);
      expect(registry.get(issues.issuesAvailableAtom)).toBe(true);
      agents.refreshAgentDirectory(registry);
      yield* AtomRegistry.getResult(registry, agents.agentDirectoryAtom, {
        suspendOnWaiting: true,
      });
      expect(registry.get(issues.servesIssuesAtom)).toBe(servesIssues);
      unmount();
    }),
  );

  it("lets the device change an agent's issues when it may write to the agent", () => {
    const { issues } = setup();
    const registry = AtomRegistry.make();
    const { update, comment } = issues.issueEnvironment;
    expect(registry.get(update.permissionAtom(agent))).toBe(true);
    expect(registry.get(comment.permissionAtom(agent))).toBe(true);
    expect(registry.get(update.permissionAtom(t3))).toBe(false);
    expect(registry.get(update.permissionAtom(null))).toBe(false);
  });
});

describe("a sleeping agent", () => {
  it("is not read with gh until the user acts on it", async () => {
    let asked = 0;
    const { issues, sandbox, execCalls } = setup(async () => {
      asked += 1;
      return { sandbox: { state: "sleeping" } };
    });
    const registry = AtomRegistry.make();
    const list = issues.issueEnvironment.list({ environmentId: agent, input: listing });
    const unmount = registry.mount(list);
    await expect.poll(() => sandbox.status(agent).state).toBe("asleep");
    await Promise.resolve();
    expect(asked).toBe(0);
    expect(execCalls).toEqual([]);
    expect(AsyncResult.isInitial(registry.get(list))).toBe(true);
    sandbox.userAction(agent);
    await expect.poll(() => AsyncResult.isSuccess(registry.get(list))).toBe(true);
    expect(execCalls.map((command) => command[0])).toEqual(["sh", "gh"]);
    unmount();
  });

  it("is read when the user acts while its state is still being asked for", async () => {
    vi.useFakeTimers({ toFake: ["Date"], now: 0 });
    const answer = Promise.withResolvers<void>();
    let asked = 0;
    const { issues, sandbox, execCalls, agents } = setup(async () => {
      asked += 1;
      await answer.promise;
      return { sandbox: { state: "sleeping" } };
    });
    const registry = AtomRegistry.make();
    const unmountAgents = registry.mount(agents.agentDirectoryAtom);
    await expect.poll(() => sandbox.status(agent).state).toBe("asleep");
    vi.setSystemTime(60_000);
    const list = issues.issueEnvironment.list({ environmentId: agent, input: listing });
    const unmount = registry.mount(list);
    await expect.poll(() => asked).toBe(1);
    sandbox.userAction(agent);
    answer.resolve();
    await expect.poll(() => AsyncResult.isSuccess(registry.get(list))).toBe(true);
    expect(execCalls.map((command) => command[0])).toEqual(["sh", "gh"]);
    unmount();
    unmountAgents();
    vi.useRealTimers();
  });

  it("is read when the user refreshes one of its issues", async () => {
    const { issues, sandbox, execCalls } = setup(async () => ({
      sandbox: { state: "sleeping" },
    }));
    const registry = AtomRegistry.make();
    const detail = issues.issueEnvironment.detail({ environmentId: agent, input: ref(github) });
    const unmount = registry.mount(detail);
    await expect.poll(() => sandbox.status(agent).state).toBe("asleep");
    await Promise.resolve();
    expect(execCalls).toEqual([]);
    registry.refresh(detail);
    await expect.poll(() => AsyncResult.isSuccess(registry.get(detail))).toBe(true);
    expect(registry.get(detail).waiting).toBe(false);
    expect(execCalls).toEqual([["gh", "api", "--method", "POST", "--input", "-", "graphql"]]);
    unmount();
  });
});

describe("dedupeAgentGitHubScopes", () => {
  const answer = (environmentId: string, keys: ReadonlyArray<string>): IssueListResult => ({
    viewers: {},
    trackers: [
      {
        tracker: github,
        host: "github.com",
        projectCount: 2,
        capabilities: null,
        configured: true,
        detail: null,
      },
    ],
    entries: keys.map((key) => ({
      tracker: github,
      host: "github.com",
      scope: key.split("#")[0]!,
      key: key.split("#")[1]!,
      displayKey: `#${key.split("#")[1]}`,
      title: key,
      url: `https://github.com/${key}`,
      author: null,
      state: { category: "open", name: "Open" },
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      closedAt: null,
      assignees: [],
      labels: [],
      commentCount: 0,
      projectId: ProjectId.make(environmentId),
      projectTitle: key.split("#")[0]!,
    })),
    errors: [],
    nextCursors: { "github.com acme/widgets": "c1", "github.com acme/gadgets": "c2" },
    scopes: ["acme/widgets", "acme/gadgets"].map((scope) => ({
      projectId: ProjectId.make(environmentId),
      tracker: github,
      host: "github.com",
      scope,
    })),
  });

  it("lists a repository two agents share under the first agent only", () => {
    const first = EnvironmentId.make("agt_1");
    const second = EnvironmentId.make("agt_2");
    const view: MergedIssueList = {
      answers: [
        [first, answer("agt_1", ["acme/widgets#7"])],
        [
          second,
          {
            ...answer("agt_2", ["acme/widgets#7", "acme/tools#3"]),
            scopes: [
              {
                projectId: ProjectId.make("agt_2"),
                tracker: github,
                host: "github.com",
                scope: "acme/widgets",
              },
              {
                projectId: ProjectId.make("agt_2"),
                tracker: github,
                host: "github.com",
                scope: "acme/tools",
              },
            ],
            nextCursors: { "github.com acme/widgets": "c1" },
          },
        ],
      ],
      error: null,
      isPending: false,
    };
    const deduped = dedupeAgentGitHubScopes(view, new Set([first, second]));
    expect(deduped.answers[0]?.[1]).toBe(view.answers[0]?.[1]);
    const kept = deduped.answers[1]?.[1];
    expect(kept?.entries.map((entry) => entry.title)).toEqual(["acme/tools#3"]);
    expect(kept?.nextCursors).toEqual({});
    expect(kept?.scopes?.map((scope) => scope.scope)).toEqual(["acme/tools"]);
    expect(kept?.trackers[0]?.projectCount).toBe(1);
    expect(dedupeAgentGitHubScopes(view, new Set())).toBe(view);
  });
});
