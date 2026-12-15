import type { ExecRequest, ExecResult, PaddockClient } from "@paddockai/client";
import {
  EnvironmentId,
  IssueTrackerKind,
  type IssueListResult,
  ProjectId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "@effect/vitest";

import type { MergedIssueList } from "./issues.ts";
import {
  createPaddockIssueAtoms,
  dedupeAgentGitHubScopes,
  type IssueTrackerAtoms,
} from "./paddockIssueAtoms.ts";
import { createPaddockSandboxActivity } from "./paddockSandbox.ts";

const github = IssueTrackerKind.make("github");
const jira = IssueTrackerKind.make("jira");
const ref = (tracker: IssueTrackerKind) => ({
  projectId: ProjectId.make("p"),
  tracker,
  scope: "acme/widgets",
  key: "7",
});
const agent = EnvironmentId.make("agt_1");
const t3 = EnvironmentId.make("env-t3");

const searchAnswer = {
  data: {
    viewer: { login: "octo" },
    search: {
      pageInfo: { hasNextPage: false, endCursor: null },
      nodes: [
        {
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
        },
      ],
    },
  },
};

const awake = async () => ({ sandbox: { state: "awake" } });

function setup(sandboxState: () => Promise<{ sandbox: { state: string } }> = awake) {
  const execCalls: Array<ReadonlyArray<string>> = [];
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
  const client = { agent: () => ({ get: sandboxState }) } as unknown as PaddockClient;
  const sandbox = createPaddockSandboxActivity(() => client);
  const issues = createPaddockIssueAtoms({
    tracker,
    agentsAtom: Atom.make(
      AsyncResult.success([
        { environmentId: agent, agent: { id: "agt_1", metadata: {} } },
        {
          environmentId: EnvironmentId.make("agt_2"),
          agent: { id: "agt_2", metadata: { name: " Second " } },
        },
      ]),
    ) as never,
    exec:
      () =>
      async (request: ExecRequest): Promise<ExecResult> => {
        execCalls.push(request.command);
        const body = request.stdin ? (JSON.parse(request.stdin) as { query: string }) : null;
        return {
          exitCode: 0,
          signal: null,
          stdout:
            request.command[0] === "sh"
              ? "https://github.com/acme/widgets.git\n"
              : JSON.stringify(
                  body?.query.includes("IssueSearch")
                    ? searchAnswer
                    : { data: { repository: { issue: { id: "I_7" } }, node: null } },
                ),
          stderr: "",
          truncated: false,
          durationMs: 0,
        };
      },
    sandbox,
    canWrite: (environmentId) => Atom.make(environmentId === agent),
    formatError: () => "failed",
  });
  return { issues, sandbox, execCalls, trackerCalls };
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
  it("sends a GitHub issue in a tracker environment to the tracker", () => {
    const { issues } = setup();
    const registry = AtomRegistry.make();
    const value = registry.get(
      issues.issueEnvironment.detail({ environmentId: t3, input: ref(github) }),
    );
    expect(AsyncResult.getOrElse(value, () => null)).toBe("tracker:detail");
  });

  it.effect("sends a Jira issue in an agent environment to the tracker", () =>
    Effect.gen(function* () {
      const { issues, trackerCalls } = setup();
      const registry = AtomRegistry.make();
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
      const { issues, execCalls, trackerCalls } = setup();
      const registry = AtomRegistry.make();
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
      expect(registry.get(issues.agentEnvironmentIdsAtom)?.has(agent)).toBe(true);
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
      expect(registry.get(issues.agentIssueEnvironmentsAtom)).toEqual([
        { environmentId: agent, label: "agt_1" },
        { environmentId: "agt_2", label: "Second" },
      ]);
    }),
  );

  it.effect("rereads an agent's lists after a write to one of its issues", () =>
    Effect.gen(function* () {
      const { issues, execCalls } = setup();
      const registry = AtomRegistry.make();
      const list = issues.issueEnvironment.list({ environmentId: agent, input: listing });
      yield* settled(registry, list);
      const searches = () => execCalls.filter((command) => command[0] === "gh").length;
      expect(searches()).toBe(1);
      yield* issues.issueEnvironment.react.run(registry, {
        environmentId: agent,
        input: { ...ref(github), content: "heart", reacted: true },
      });
      const afterWrite = searches();
      yield* settled(registry, list);
      expect(searches()).toBe(afterWrite + 1);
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
    await expect.poll(() => asked).toBe(1);
    await Promise.resolve();
    expect(execCalls).toEqual([]);
    expect(AsyncResult.isInitial(registry.get(list))).toBe(true);
    sandbox.userAction(agent);
    await expect.poll(() => AsyncResult.isSuccess(registry.get(list))).toBe(true);
    expect(execCalls.map((command) => command[0])).toEqual(["sh", "gh"]);
    unmount();
  });

  it("is read when the user acts while its state is still being asked for", async () => {
    const answer = Promise.withResolvers<void>();
    let asked = 0;
    const { issues, sandbox, execCalls } = setup(async () => {
      asked += 1;
      await answer.promise;
      return { sandbox: { state: "sleeping" } };
    });
    const registry = AtomRegistry.make();
    const list = issues.issueEnvironment.list({ environmentId: agent, input: listing });
    const unmount = registry.mount(list);
    await expect.poll(() => asked).toBe(1);
    sandbox.userAction(agent);
    answer.resolve();
    await expect.poll(() => AsyncResult.isSuccess(registry.get(list))).toBe(true);
    expect(execCalls.map((command) => command[0])).toEqual(["sh", "gh"]);
    unmount();
  });

  it("is read when the user refreshes one of its issues", async () => {
    let asked = 0;
    const { issues, execCalls } = setup(async () => {
      asked += 1;
      return { sandbox: { state: "sleeping" } };
    });
    const registry = AtomRegistry.make();
    const detail = issues.issueEnvironment.detail({ environmentId: agent, input: ref(github) });
    const unmount = registry.mount(detail);
    await expect.poll(() => asked).toBe(1);
    await Promise.resolve();
    expect(execCalls).toEqual([]);
    registry.refresh(detail);
    await expect.poll(() => execCalls.length).toBe(1);
    expect(execCalls[0]?.slice(0, 2)).toEqual(["gh", "api"]);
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
