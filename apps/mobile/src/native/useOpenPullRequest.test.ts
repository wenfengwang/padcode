import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  dispatch: vi.fn(),
  lookups: new Map<number, PromiseWithResolvers<unknown>>(),
  bindingReads: 0,
}));

vi.mock("@react-navigation/native", () => ({
  useNavigation: () => ({ dispatch: state.dispatch }),
  useRoute: () => ({ params: undefined }),
  StackActions: { push: (name: string, params: unknown) => ({ name, params }) },
}));
vi.mock("../state/entities", () => ({
  useProjects: () => [
    {
      id: "project",
      environmentId: "env",
      repositoryIdentity: {
        canonicalKey: "github.com/o/r",
        provider: "github",
        displayName: "o/r",
        owner: "o",
        name: "r",
      },
    },
  ],
  useThreadShell: () => null,
}));
vi.mock("../state/atom-registry", () => ({
  appAtomRegistry: {
    get: () => new Map([["env", { environment: { capabilities: { issues: true } } }]]),
  },
}));
vi.mock("../state/server", () => ({ environmentServerConfigsAtom: {} }));
vi.mock("../state/issueTrackers", () => ({
  issueTrackerEnvironment: { connections: "connections" },
}));
vi.mock("../state/issues", () => ({
  readServesIssues: () => (environmentId: string, tracker?: string) =>
    environmentId === "env" && (tracker === undefined || tracker === "github"),
}));
vi.mock("../state/pull-requests", () => ({ composerPullRequests: {} }));
vi.mock("../state/use-thread-pr", () => ({
  withKnownPullRequestSummary: (params: unknown) => params,
}));
vi.mock("../lib/openExternalUrl", () => ({ tryOpenWebLink: vi.fn() }));
vi.mock("@t3tools/client-runtime/state/runtime", () => ({ isAtomCommandInterrupted: () => false }));
vi.mock("../lib/pullRequestNavigation", () => ({
  nativePullRequestDestination: () => null,
  pullRequestCandidateForIssueLink: (url: string) => ({
    target: { repository: "o/r", number: Number(url.split("/").pop()) },
  }),
}));
vi.mock("../state/use-atom-query-runner", () => ({
  useAtomQueryRunner:
    (family: unknown) =>
    ({ input }: { input: { number: number } }) => {
      if (family === "connections") {
        state.bindingReads += 1;
        return Promise.resolve({ _tag: "Failure" });
      }
      const lookup = Promise.withResolvers<unknown>();
      state.lookups.set(input.number, lookup);
      return lookup.promise;
    },
}));

import { tryOpenWebLink } from "../lib/openExternalUrl";
import { useNavigateToPullRequest } from "./useOpenPullRequest";

it("keeps the newer reference when an older one's lookup finishes last", async () => {
  const open = useNavigateToPullRequest();
  const context = { environmentId: "env", projectId: "project" };
  const first = open("https://github.com/o/r/issues/41", context);
  const second = open("https://github.com/o/r/issues/42", context);
  state.lookups.get(42)!.resolve({ _tag: "Success", value: {} });
  await second;
  state.lookups.get(41)!.resolve({ _tag: "Success", value: {} });
  await first;
  expect(state.dispatch.mock.calls.map(([action]) => action.params.number)).toEqual([42]);
});

it("leaves an agent's Linear link to the browser without asking for tracker bindings", async () => {
  state.dispatch.mockReset();
  state.bindingReads = 0;
  const url = "https://linear.app/acme/issue/API-4";
  await useNavigateToPullRequest()(url, { environmentId: "env", projectId: "project" });
  expect(state.bindingReads).toBe(0);
  expect(state.dispatch).not.toHaveBeenCalled();
  expect(tryOpenWebLink).toHaveBeenCalledWith(url, "pull-request");
});
