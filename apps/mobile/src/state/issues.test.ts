import type { ExecRequest, ExecResult } from "@paddockai/client";
import { EnvironmentId, IssueTrackerKind, ProjectId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { type AsyncResult, type Atom, AtomRegistry } from "effect/reactivity";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";

const harness = vi.hoisted(() => ({
  execs: [] as Array<{ readonly environmentId: string; readonly request: ExecRequest }>,
}));

vi.mock("react-native", () => ({
  AppState: { currentState: "active", addEventListener: () => ({ remove: () => {} }) },
  AccessibilityInfo: { addEventListener: () => ({ remove: () => {} }) },
}));
vi.mock("../connection/runtime", () => ({ connectionAtomRuntime: {} }));
vi.mock("expo-constants", () => ({ default: { expoConfig: {} } }));
vi.mock("./presentation", async () => {
  const { Atom } = await import("effect/reactivity");
  return { environmentPresentations: { serverConfigsAtom: Atom.make(new Map()) } };
});
vi.mock("../padcodeApi", async (original) => ({
  ...(await original<typeof import("../padcodeApi")>()),
  fetchAgents: async () => [{ id: "agt_mobile", metadata: { name: "Phone agent" } }],
  execInAgent: async (environmentId: string, request: ExecRequest): Promise<ExecResult> => {
    harness.execs.push({ environmentId, request });
    const query = request.stdin ? (JSON.parse(request.stdin) as { query?: string }).query : "";
    const stdout =
      request.command[0] === "sh"
        ? "https://github.com/acme/widgets.git\n"
        : query?.includes("IssueSearch")
          ? JSON.stringify({
              data: {
                viewer: { login: "octo" },
                search: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      __typename: "Issue",
                      number: 7,
                      title: "Widgets crash on launch",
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
            })
          : query?.includes("IssueNode")
            ? JSON.stringify({
                data: { repository: { issue: { id: "I_7", state: "OPEN", stateReason: null } } },
              })
            : "{}";
    return { exitCode: 0, signal: null, stdout, stderr: "", truncated: false, durationMs: 0 };
  },
}));

import { recordAgentToken } from "./agents";
import { appAtomRegistry } from "./atom-registry";
import { issueEnvironment } from "./issues";
import { padcodeAuthAtom } from "./padcodeAuthState";
import { sandboxActivity } from "./sandboxActivity";

const agent = EnvironmentId.make("agt_mobile");

const read = <A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) =>
  Effect.scoped(
    Effect.gen(function* () {
      yield* AtomRegistry.mount(appAtomRegistry, atom);
      return yield* AtomRegistry.getResult(appAtomRegistry, atom, { suspendOnWaiting: true });
    }),
  );

it.effect("lists an agent's GitHub issues and comments on one with gh in its sandbox", () =>
  Effect.gen(function* () {
    appAtomRegistry.set(padcodeAuthAtom, {
      status: "signedIn",
      me: { userId: "user-1" } as never,
    });
    sandboxActivity.userAction(agent);
    recordAgentToken(
      appAtomRegistry,
      { agentIds: [agent] },
      { grants: ["sessions:manage", "files:read", "files:write"] },
    );

    const list = yield* read(
      issueEnvironment.list({
        environmentId: agent,
        input: { state: "open", involvement: "all", limit: 50 },
      }),
    );
    expect(list.entries.map((entry) => [entry.scope, entry.key, entry.title])).toEqual([
      ["acme/widgets", "7", "Widgets crash on launch"],
    ]);

    expect(appAtomRegistry.get(issueEnvironment.comment.permissionAtom(agent))).toBe(true);
    yield* issueEnvironment.comment.run(appAtomRegistry, {
      environmentId: agent,
      input: {
        projectId: ProjectId.make("/home/user/workspace"),
        tracker: IssueTrackerKind.make("github"),
        scope: "acme/widgets",
        key: "7",
        body: "Fixed on main.",
      },
    });
    const posted = harness.execs.at(-1);
    expect(posted?.environmentId).toBe(agent);
    expect(posted?.request.command).toEqual([
      "gh",
      "api",
      "--method",
      "POST",
      "--input",
      "-",
      "repos/acme/widgets/issues/7/comments",
    ]);
    expect(JSON.parse(posted?.request.stdin ?? "null")).toEqual({ body: "Fixed on main." });
  }),
);
