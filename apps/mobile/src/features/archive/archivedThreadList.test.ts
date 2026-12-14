import type { Session } from "@paddockai/client";
import { paddockArchivedShellSnapshot } from "@t3tools/client-runtime/paddock-sessions";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { buildArchivedThreadGroups } from "./archivedThreadList";

const environmentId = "agt_1" as EnvironmentId;

function session(id: string, cwd: string | null): Session {
  return {
    id,
    agentId: "agt_1",
    externalId: null,
    harness: "claude-code",
    cwd,
    metadata: { title: id, archived: "2026-01-02T03:04:05.000Z" },
    config: {
      model: null,
      smallModel: null,
      effort: null,
      speed: null,
      permissionMode: null,
      rules: null,
      env: {},
      mcpServers: [],
      plugins: [],
      marketplaces: [],
      skills: [],
      askUserTimeout: null,
    },
    createdAt: "2026-12-09T10:00:00.000Z",
    deleted: false,
    summary: {
      running: false,
      lastTurn: null,
      queued: 0,
      pendingQuestions: [],
      background: { threads: [], tasks: [] },
      turns: 0,
      turnsDurationMs: 0,
      lastActivityAt: "2026-12-09T11:00:00.000Z",
    },
  } as unknown as Session;
}

const project = (id: string, title: string) =>
  ({ id, environmentId, title, workspaceRoot: id }) as unknown as EnvironmentProject;

describe("archived thread groups", () => {
  it("lists each archived thread once, under the project of its folder", () => {
    const snapshot = paddockArchivedShellSnapshot([
      session("root", null),
      session("alpha", "alpha"),
    ]);
    const groups = buildArchivedThreadGroups({
      snapshots: [{ environmentId, snapshot }],
      projects: [
        project("/home/user/workspace", "Agent"),
        project("/home/user/workspace/alpha", "alpha"),
        project("/home/user/workspace/beta", "beta"),
      ],
      environmentLabels: {},
      environmentId: null,
      searchQuery: "",
      sortOrder: "newest",
    });
    expect(
      Object.fromEntries(
        groups.map((group) => [
          group.project.title,
          group.threads.map((entry) => String(entry.id)).toSorted(),
        ]),
      ),
    ).toEqual({ Agent: ["root"], alpha: ["alpha"] });
    expect(groups[0]?.threads[0]?.archivedAt).toBe("2026-01-02T03:04:05.000Z");
  });
});
