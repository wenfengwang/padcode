import type { EnvironmentProject } from "@t3tools/client-runtime/state/models";
import {
  EnvironmentId,
  ProjectId,
  SourceControlProviderKind,
  type PullRequestListEntry,
} from "@t3tools/contracts";
import {
  createMemoryHistory,
  createRootRoute,
  createRoute,
  createRouter,
  Outlet,
  RouterProvider,
} from "@tanstack/react-router";
import { expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({
  environments: {
    environments: [
      {
        environmentId: "env-1",
        label: "Local",
        connection: { phase: "connected" },
        serverConfig: {
          environment: { capabilities: { pullRequests: true }, platform: { machine: "linux" } },
        },
      },
    ],
  },
  projects: [] as EnvironmentProject[],
  hostList: {
    data: {} as unknown,
    error: null,
    isPending: false,
    observations: [],
    refresh: () => {},
    retry: () => {},
  },
  stats: { stats: null, isPending: false, refresh: () => {} },
  turnRefreshes: [] as ReadonlyArray<never>,
}));

vi.mock(import("~/state/environments"), async (original) => ({
  ...(await original()),
  useEnvironments: (() => state.environments) as never,
  useConnectionEnvironments: (() => state.environments) as never,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useProjects: () => state.projects,
}));
vi.mock(import("~/state/paddockSessions"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    agentSessionsReadAtom: (() => Atom.make(true)) as never,
    allAgentSessionsReadAtom: Atom.make(true) as never,
  };
});
vi.mock(import("~/state/pullRequests"), async (original) => ({
  ...(await original()),
  usePullRequestHostList: (() => state.hostList) as never,
  usePullRequestListStats: (() => state.stats) as never,
  usePullRequestTurnRefreshes: (() => state.turnRefreshes) as never,
  useSharedPullRequestSummary: () => null,
}));
vi.mock("./PullRequestDetailPanel", () => ({
  PullRequestDetailPanel: (props: { reference: { number: number }; revealUrl?: string }) => (
    <output aria-label="Open pull request">
      {`#${props.reference.number} ${props.revealUrl ?? "no link"}`}
    </output>
  ),
}));

import { act, render } from "../../../test/render";
import {
  PULL_REQUESTS_PANEL_REF,
  selectThreadRightPanelState,
  useRightPanelStore,
} from "~/rightPanelStore";
import { Route } from "~/routes/_chat.pull-requests";
import { mergePullRequestLists } from "./pullRequestList.logic";

import "~/index.css";

const environmentId = EnvironmentId.make("env-1");
const projectId = ProjectId.make("project-1");
const github = SourceControlProviderKind.make("github");
const urlOf = (number: number) => `https://github.com/example/repo/pull/${number}`;
const entry = (number: number): PullRequestListEntry => ({
  projectId,
  projectTitle: "repo",
  provider: github,
  host: "github.com",
  repository: "example/repo",
  number,
  title: `Change ${number}`,
  url: urlOf(number),
  state: "open",
  isDraft: false,
  author: null,
  baseBranch: "main",
  headBranch: `change-${number}`,
  additions: 1,
  deletions: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  mergeability: "unknown",
  viewerReviewRequested: false,
  labels: [],
});

const link = (number: number, extra: Record<string, unknown> = {}) =>
  `/pull-requests?${new URLSearchParams(
    Object.entries({
      repository: "example/repo",
      number,
      selectedProjectId: projectId,
      selectedHost: "github.com",
      selectedEnvironmentId: environmentId,
      ...extra,
    }).map(([key, value]) => [key, String(value)]),
  )}`;

async function open(path: string) {
  useRightPanelStore.setState({ byThreadKey: {}, userActionRevisionByThreadKey: {} });
  state.projects = [
    {
      id: projectId,
      environmentId,
      title: "repo",
      workspaceRoot: "/tmp/repo",
      defaultModelSelection: null,
      scripts: [],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
      repositoryIdentity: {
        canonicalKey: "github.com/example/repo",
        locator: {
          source: "git-remote",
          remoteName: "origin",
          remoteUrl: "https://github.com/example/repo.git",
        },
        provider: github,
        displayName: "example/repo",
      },
    },
  ];
  state.hostList = {
    ...state.hostList,
    data: mergePullRequestLists([
      [
        environmentId,
        {
          entries: [entry(1), entry(2)],
          providers: [],
          viewers: {},
          errors: [],
          truncated: false,
          nextCursors: {},
        },
      ],
    ]),
  };
  const root = createRootRoute({ component: Outlet });
  const chat = createRoute({ getParentRoute: () => root, id: "_chat", component: Outlet });
  const pullRequests = createRoute({
    getParentRoute: () => chat,
    path: "pull-requests",
    validateSearch: Route.options.validateSearch!,
    component: Route.options.component!,
  });
  const router = createRouter({
    routeTree: root.addChildren([chat.addChildren([pullRequests])]),
    history: createMemoryHistory({ initialEntries: [path] }),
    disableGlobalCatchBoundary: true,
  });
  const screen = await render(<RouterProvider router={router} />, { router: false });
  return {
    screen,
    router,
    /** A render that changes nothing the page's URL names. */
    rerender: () =>
      act(() => {
        state.hostList = { ...state.hostList };
        return router.navigate({
          to: "/pull-requests",
          search: (previous: object) => ({ ...previous, sort: "newest" }),
        } as never);
      }),
    async [Symbol.asyncDispose]() {
      await screen[Symbol.asyncDispose]();
    },
  };
}

const panel = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, PULL_REQUESTS_PANEL_REF);

it("opens the pull requests pressed in the list", async () => {
  await using page = await open("/pull-requests");
  const detail = page.screen.getByLabelText("Open pull request");
  await expect.element(page.screen.getByRole("button", { name: /Change 1/ }).first()).toBeVisible();
  for (const number of [1, 2]) {
    await act(() =>
      (
        page.screen
          .getByRole("button", { name: new RegExp(`Change ${number}`) })
          .first()
          .element() as HTMLElement
      ).click(),
    );
    await expect.element(detail).toHaveTextContent(`#${number} no link`);
    expect(page.router.state.location.search).toMatchObject({ number });
  }
});

it("opens the pull request a link names, and follows back and forward", async () => {
  await using page = await open(link(1));
  const detail = page.screen.getByLabelText("Open pull request");
  await expect.element(detail).toHaveTextContent("#1 no link");
  expect(useRightPanelStore.getState().getUserActionRevision(PULL_REQUESTS_PANEL_REF)).toBe(1);

  await act(() => page.router.history.push(link(2)));
  await expect.element(detail).toHaveTextContent("#2 no link");
  await act(() => page.router.history.back());
  await expect.element(detail).toHaveTextContent("#1 no link");
  await act(() => page.router.history.forward());
  await expect.element(detail).toHaveTextContent("#2 no link");
  expect(panel().surfaces).toHaveLength(2);
});

it("leaves a closed panel closed when the page renders again", async () => {
  await using page = await open(link(1));
  await expect.element(page.screen.getByLabelText("Open pull request")).toBeVisible();
  // Closed in the store alone, so the URL still names the pull request.
  await act(() => useRightPanelStore.getState().close(PULL_REQUESTS_PANEL_REF));
  await page.rerender();
  expect(page.router.state.location.search).toMatchObject({ number: 1, sort: "newest" });
  expect(panel().isOpen).toBe(false);
});

it("reveals a link once and drops it from the URL", async () => {
  const selectedUrl = `${urlOf(1)}#issuecomment-5`;
  await using page = await open(link(1, { selectedUrl }));
  await expect
    .element(page.screen.getByLabelText("Open pull request"))
    .toHaveTextContent(`#1 ${selectedUrl}`);
  await expect
    .poll(() => (page.router.state.location.search as { selectedUrl?: string }).selectedUrl)
    .toBeUndefined();
  const surface = panel().surfaces[0]!;
  await act(() =>
    useRightPanelStore
      .getState()
      .settlePullRequestReveal(PULL_REQUESTS_PANEL_REF, surface.id, selectedUrl),
  );
  await page.rerender();
  await expect
    .element(page.screen.getByLabelText("Open pull request"))
    .toHaveTextContent("#1 no link");
});
