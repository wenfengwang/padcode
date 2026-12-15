import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { type EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

import { createScratchProjectActions } from "./useScratchProject";

const first = "agt_first" as EnvironmentId;
const second = "agt_second" as EnvironmentId;

const project = (environmentId: EnvironmentId, workspaceRoot: string) =>
  ({ environmentId, id: ProjectId.make(workspaceRoot), workspaceRoot }) as EnvironmentProject;

function actions(
  agents: ReadonlyArray<EnvironmentId>,
  threads: ReadonlyArray<{ environmentId: EnvironmentId; updatedAt: string }> = [],
) {
  const handleNewThread = vi.fn(async () => null);
  return {
    handleNewThread,
    ...createScratchProjectActions({
      agents: () => agents,
      threads: () => threads,
      projects: () => [
        project(first, "/home/user/workspace/app"),
        project(first, "/home/user/workspace"),
        project(second, "/home/user/workspace"),
      ],
      handleNewThread,
    }),
  };
}

describe("scratchEnvironmentId", () => {
  it("keeps the agent on screen, else picks the last active agent, else the only one", () => {
    const threads = [
      { environmentId: first, updatedAt: "2026-01-01" },
      { environmentId: second, updatedAt: "2026-01-02" },
    ];
    expect(actions([first, second], threads).scratchEnvironmentId(first)).toBe(first);
    expect(actions([first, second], threads).scratchEnvironmentId(null)).toBe(second);
    expect(actions([first]).scratchEnvironmentId("gone" as EnvironmentId)).toBe(first);
    expect(actions([first, second]).scratchEnvironmentId(null)).toBeNull();
    expect(actions([]).scratchEnvironmentId(null)).toBeNull();
  });
});

describe("startScratchThread", () => {
  it("opens a draft in the agent's own workspace folder", async () => {
    const scratch = actions([first, second]);
    await scratch.startScratchThread(second);
    expect(scratch.handleNewThread).toHaveBeenCalledExactlyOnceWith({
      environmentId: second,
      projectId: "/home/user/workspace",
    });
  });
});
