import { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import { use } from "react";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { ThreadRepositorySections } from "./ThreadRepositorySections";

const state = vi.hoisted(() => ({
  edits: [] as string[],
  repositories: ["a", "b"],
  timeline: {
    loading: false,
    loadingMore: false,
    hasMore: true,
    error: null,
    loadMore: vi.fn(async () => {}),
  },
}));

const { TimelineContext } = await vi.hoisted(async () => {
  const { createContext } = await import("react");
  return { TimelineContext: createContext<unknown>(null) };
});

vi.mock("~/state/paddockThread", () => ({ usePaddockThreadTimeline: () => use(TimelineContext) }));
vi.mock("~/state/agentFiles", () => ({
  listAgentRepositories: () => "repositories",
  useAgentFilesAccess: () => ({ canReadFiles: true }),
}));
vi.mock(import("~/state/query"), async (original) => ({
  ...(await original()),
  useEnvironmentQuery: (query: unknown) =>
    ({
      data:
        query === "repositories"
          ? {
              folders: state.repositories.map((name) => ({
                path: `/project/${name}`,
                name,
                state: "git",
              })),
            }
          : null,
      error: null,
    }) as never,
}));
vi.mock(import("~/state/entities"), async (original) => ({
  ...(await original()),
  useQuietThreadProjection: () =>
    ({
      projection: {
        checkpoints: [],
        checkpointScopes: [],
        visibleTurnItems: state.edits.map((path) => ({
          item: { type: "file_change", status: "completed", changes: [{ path }] },
        })),
      },
    }) as never,
}));

const notice = "Only the loaded part of this conversation was checked for changed repositories.";

const sections = (props: { worktreePath?: string; folderIsRepo?: boolean } = {}) => (
  <TimelineContext value={state.timeline}>
    <div style={{ width: 280 }}>
      <ThreadRepositorySections
        environmentId={EnvironmentId.make("environment")}
        threadId={ThreadId.make("thread")}
        projectId={ProjectId.make("/project")}
        isServerThread
        isAgentThread
        tracksFolders={false}
        worktreePath={props.worktreePath ?? null}
        threadCwd="/project"
        folderIsRepo={props.folderIsRepo ?? false}
        taskFolder={null}
        onTaskFolderChange={() => {}}
        showActions={false}
      />
    </div>
  </TimelineContext>
);

function setup(edits: string[], repositories = ["a", "b"]) {
  state.edits = edits;
  state.repositories = repositories;
  state.timeline = { ...state.timeline, hasMore: true, loadMore: vi.fn(async () => {}) };
}

it("offers the earlier turns that may name more changed repositories", async () => {
  setup(["a/file.ts"]);
  await using screen = await render(sections());
  await expect.element(page.getByRole("group", { name: "Repository a" })).toBeVisible();
  await expect.element(page.getByRole("group", { name: "Repository b" })).not.toBeInTheDocument();
  await expect.element(page.getByText(notice)).toBeVisible();
  expect(state.timeline.loadMore).not.toHaveBeenCalled();
  await userEvent.click(page.getByRole("button", { name: "Load earlier turns" }));
  expect(state.timeline.loadMore).toHaveBeenCalledOnce();

  state.edits = ["b/file.ts", "a/file.ts"];
  state.timeline = { ...state.timeline, hasMore: false };
  await screen.rerender(sections());
  await expect.element(page.getByRole("group", { name: "Repository b" })).toBeVisible();
  await expect.element(page.getByText(notice)).not.toBeInTheDocument();
});

it("says so when the loaded turns changed no repository", async () => {
  setup([]);
  await using _screen = await render(sections());
  await expect.element(page.getByText(notice)).toBeVisible();
});

it.each([
  { label: "one repository", repositories: ["a"], props: {} },
  { label: "a worktree", repositories: ["a", "b"], props: { worktreePath: "/worktree" } },
  { label: "its own repository", repositories: ["a", "b"], props: { folderIsRepo: true } },
])("says nothing about loaded turns in a thread with $label", async ({ repositories, props }) => {
  setup(["a/file.ts"], repositories);
  await using _screen = await render(sections(props));
  await expect.element(page.getByRole("group", { name: "Repository a" })).toBeVisible();
  await expect.element(page.getByText(notice)).not.toBeInTheDocument();
});
