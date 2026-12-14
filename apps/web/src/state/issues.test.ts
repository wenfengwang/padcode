import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import {
  EnvironmentId,
  IssueTrackerKind,
  type IssueListResult,
  ProjectId,
} from "@t3tools/contracts";
import type { MergedIssueList } from "@t3tools/client-runtime/state/issues";

const mocks = vi.hoisted(() => ({
  execCalls: [] as Array<ReadonlyArray<string>>,
  trackerCalls: [] as string[],
}));

vi.mock(import("../connection/runtime"), () => ({ connectionAtomRuntime: {} as never }));
vi.mock(import("./environments"), () => ({ useIssuesSupported: () => false }));
vi.mock(import("./presentation"), () => ({
  environmentPresentations: { serverConfigsAtom: Atom.make(new Map()) } as never,
}));
vi.mock(import("./query"), () => ({
  formatEnvironmentQueryError: () => "failed",
  useEnvironmentQuery: (() => ({})) as never,
}));
vi.mock(import("./agents"), () => ({
  agentEnvironmentsAtom: Atom.make(
    AsyncResult.success([
      { environmentId: "agt_1", agent: { id: "agt_1", metadata: {} } },
      { environmentId: "agt_2", agent: { id: "agt_2", metadata: { name: "Second" } } },
    ]),
  ) as never,
}));
vi.mock(import("./paddockClient"), () => ({ readPaddockClient: (() => ({})) as never }));
vi.mock(import("./paddockSessions"), async () => {
  const { paddockShellSnapshot } = await import("@t3tools/client-runtime/paddock-sessions");
  const linkedSession = {
    id: "ses_linked",
    agentId: "agt_1",
    cwd: "widgets",
    metadata: {
      title: "Fix it",
      issues: JSON.stringify([
        {
          tracker: "github",
          host: "github.com",
          scope: "acme/widgets",
          key: "7",
          url: "https://github.com/acme/widgets/issues/7",
          source: "manual",
          linkedAt: "2026-12-09T10:00:00.000Z",
        },
      ]),
    },
    config: { model: null, effort: null, permissionMode: null },
    createdAt: "2026-12-09T10:00:00.000Z",
    deleted: false,
    harness: "claude-code",
    summary: {
      running: false,
      lastTurn: null,
      queued: 0,
      pendingQuestions: [],
      background: { threads: 0, tasks: 0 },
      lastActivityAt: "2026-12-09T11:00:00.000Z",
    },
  };
  return {
    agentSessionsAtom: (() => Atom.make([linkedSession])) as never,
    agentShellSnapshotAtom: (() =>
      Atom.make(paddockShellSnapshot([linkedSession] as never))) as never,
  };
});
vi.mock(import("./vcs"), () => ({
  agentGitExec: (() => async (request: { readonly command: ReadonlyArray<string> }) => {
    mocks.execCalls.push(request.command);
    return {
      exitCode: 0,
      signal: null,
      stdout: JSON.stringify({ data: { repository: { issue: { id: "I_7" } }, node: null } }),
      stderr: "",
      truncated: false,
      durationMs: 0,
    };
  }) as never,
}));
vi.mock(import("@t3tools/client-runtime/state/issues"), async (original) => {
  const actual = await original();
  const query = (name: string) => () => Atom.make(AsyncResult.success(`tracker:${name}`));
  const command = (name: string) => ({
    label: name,
    run: () =>
      Effect.sync(() => {
        mocks.trackerCalls.push(name);
      }),
    permissionAtom: () => Atom.make(false),
  });
  return {
    ...actual,
    createIssueEnvironmentAtoms: (() => ({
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
    })) as never,
  };
});

const { agentEnvironmentIdsAtom, dedupeAgentGitHubScopes, issueEnvironment } =
  await import("./issues");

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

describe("issue routing", () => {
  it("sends a GitHub issue in a tracker environment to the tracker", () => {
    const registry = AtomRegistry.make();
    const value = registry.get(issueEnvironment.detail({ environmentId: t3, input: ref(github) }));
    expect(AsyncResult.getOrElse(value, () => null)).toBe("tracker:detail");
  });

  it.effect("sends a Jira issue in an agent environment to the tracker", () =>
    Effect.gen(function* () {
      const registry = AtomRegistry.make();
      const value = registry.get(
        issueEnvironment.detail({ environmentId: agent, input: ref(jira) }),
      );
      expect(AsyncResult.getOrElse(value, () => null)).toBe("tracker:detail");
      mocks.trackerCalls.length = 0;
      yield* issueEnvironment.react.run(registry, {
        environmentId: agent,
        input: { ...ref(jira), content: "heart", reacted: true },
      });
      expect(mocks.trackerCalls).toEqual(["react"]);
    }),
  );

  it.effect("sends a GitHub issue in an agent environment to gh", () =>
    Effect.gen(function* () {
      const registry = AtomRegistry.make();
      mocks.execCalls.length = 0;
      mocks.trackerCalls.length = 0;
      const linked = registry.get(
        issueEnvironment.linkedThreads({
          environmentId: agent,
          input: { tracker: github, host: "github.com", scope: "acme/widgets", key: "7" },
        }),
      );
      expect(AsyncResult.getOrElse(linked, () => null)).toEqual({
        threads: [
          {
            id: "ses_linked",
            projectId: "/home/user/workspace/widgets",
            title: "Fix it",
            archivedAt: null,
            settled: false,
          },
        ],
      });
      yield* issueEnvironment.react.run(registry, {
        environmentId: agent,
        input: { ...ref(github), content: "heart", reacted: true },
      });
      expect(mocks.trackerCalls).toEqual([]);
      expect(mocks.execCalls[0]?.slice(0, 2)).toEqual(["gh", "api"]);
      expect(registry.get(agentEnvironmentIdsAtom)?.has(agent)).toBe(true);
    }),
  );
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
