import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

vi.mock(import("../issue/IssueDetailPanel"), () => ({
  IssueDetailPanel: (() => <p>Issue detail</p>) as never,
}));
vi.mock(import("../pullRequest/PullRequestGhosts"), async (original) => ({
  ...(await original()),
  PullRequestDetailGhost: (() => <p>Loading issue</p>) as never,
}));

import { render } from "../../../test/render";
import { RightPanelSurfaceContent } from "./RightPanelSurfaceContent";

const environmentId = EnvironmentId.make("agt_1");
const threadRef = { environmentId, threadId: ThreadId.make("thread") };

function panel(issueSupport: "unknown" | "served" | "unavailable") {
  return (
    <RightPanelSurfaceContent
      surface={{
        id: "issue:github:owner/repo#7",
        kind: "issue",
        projectId: "/home/user/workspace",
        tracker: "github",
        scope: "owner/repo",
        key: "7",
      }}
      activeSurfaceId="issue:github:owner/repo#7"
      threadRef={threadRef}
      environmentId={environmentId}
      visible
      composerDraftTarget={threadRef}
      previewScripts={undefined}
      workspaceRevision={null}
      onRepositoriesListed={() => {}}
      getShortcutContext={() => ({}) as never}
      onSendAnnotation={() => {}}
      onCloseSurface={() => {}}
      terminal={{} as never}
      pullRequest={{
        capabilityKnown: issueSupport !== "unknown",
        supported: issueSupport !== "unknown",
        projectId: null,
        pullRequests: [],
        linkedPullRequest: null,
        branchPullRequest: null,
        onBack: undefined,
      }}
      issueSupport={issueSupport}
      files={{} as never}
      sideChatParentPanel={null as never}
    />
  );
}

it("waits on a restored issue tab until the agent is listed, then shows the issue", async () => {
  await using screen = await render(panel("unknown"));
  await expect.element(screen.getByText("Loading issue")).toBeVisible();
  expect(screen.getByText("Issues unavailable").query()).toBeNull();
  await screen.rerender(panel("served"));
  await expect.element(screen.getByText("Issue detail")).toBeVisible();
});
