import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

vi.mock(import("../issue/IssueDetailPanel"), () => ({
  IssueDetailPanel: (() => <p>Issue detail</p>) as never,
}));

import { render } from "../../../test/render";
import { RightPanelSurfaceContent } from "./RightPanelSurfaceContent";

const environmentId = EnvironmentId.make("agt_1");

it("opens an agent's issue beside its thread, which has no T3 server config", async () => {
  await using screen = await render(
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
      threadRef={{ environmentId, threadId: ThreadId.make("thread") }}
      environmentId={environmentId}
      visible
      composerDraftTarget={{ environmentId, threadId: ThreadId.make("thread") }}
      previewScripts={undefined}
      workspaceRevision={null}
      getShortcutContext={() => ({}) as never}
      onSendAnnotation={() => {}}
      onCloseSurface={() => {}}
      terminal={{} as never}
      pullRequest={{
        capabilityKnown: false,
        supported: false,
        projectId: null,
        pullRequests: [],
        linkedPullRequest: null,
        branchPullRequest: null,
        onBack: undefined,
      }}
      issuesSupported
      files={{} as never}
      sideChatParentPanel={null as never}
    />,
  );
  await expect.element(screen.getByText("Issue detail")).toBeVisible();
});
