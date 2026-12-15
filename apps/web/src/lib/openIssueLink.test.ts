import {
  EnvironmentId,
  IssueTrackerKind,
  ProjectId,
  SourceControlProviderKind,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const state = vi.hoisted(() => ({ openIssue: vi.fn() }));
const environmentId = EnvironmentId.make("env");

vi.mock("@tanstack/react-router", () => ({ useNavigate: () => vi.fn() }));
vi.mock("../components/issue/issueListPreferences", () => ({
  readIssueListPreferences: () => ({}),
}));
vi.mock("../rightPanelStore", () => ({
  ISSUES_PANEL_REF: { environmentId: "issues", threadId: "issues" },
  PULL_REQUESTS_PANEL_REF: { environmentId: "pulls", threadId: "pulls" },
  useRightPanelStore: { getState: () => ({ openIssue: state.openIssue }) },
}));
vi.mock("../state/entities", () => ({
  useProjects: () => [
    {
      id: ProjectId.make("project"),
      environmentId,
      repositoryIdentity: {
        canonicalKey: "github.com/owner/repo",
        provider: SourceControlProviderKind.make("github"),
        displayName: "owner/repo",
        owner: "owner",
        name: "repo",
      },
    },
  ],
}));
vi.mock("../state/issues", () => ({
  useServesIssues: () => (id: EnvironmentId, tracker?: string) =>
    id === environmentId && (tracker === undefined || tracker === "github"),
}));

const { useOpenIssueLink } = await import("./openIssueLink");

const url = "https://github.com/owner/repo/issues/1";
const threadRef = { environmentId, threadId: ThreadId.make("thread") };

function setup() {
  state.openIssue.mockReset();
}

function click(modifiers: { altKey?: boolean; shiftKey?: boolean } = {}) {
  return {
    metaKey: false,
    ctrlKey: false,
    ...modifiers,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  };
}

describe("useOpenIssueLink", () => {
  it("opens a plain click on a bound repository's issue beside the thread", () => {
    setup();
    const event = click();
    expect(useOpenIssueLink(threadRef)(event, url)).toBe(true);
    expect(event.preventDefault).toHaveBeenCalled();
    expect(state.openIssue).toHaveBeenCalledWith(
      threadRef,
      expect.objectContaining({ tracker: "github", scope: "owner/repo", key: "1" }),
    );
  });

  it("leaves a Linear issue to the browser in an agent, which serves GitHub only", () => {
    setup();
    const event = click();
    const linear = IssueTrackerKind.make("linear");
    const trackers = {
      trackers: [
        {
          tracker: linear,
          displayName: "Linear",
          host: "linear.app",
          scopeNoun: "team",
          credential: { label: "Personal API key", helpUrl: null },
          connected: true,
          account: "julius",
          detail: null,
          workspace: "acme",
          scopes: [],
        },
      ],
      bindings: { [ProjectId.make("project")]: { tracker: linear, scope: "API" } },
    };
    expect(
      useOpenIssueLink(threadRef)(
        event,
        "https://linear.app/acme/issue/API-4",
        undefined,
        trackers as never,
      ),
    ).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(state.openIssue).not.toHaveBeenCalled();
  });

  it.each(["altKey", "shiftKey"] as const)("leaves %s clicks to the ordinary link", (modifier) => {
    setup();
    const event = click({ [modifier]: true });
    expect(useOpenIssueLink(threadRef)(event, url)).toBe(false);
    expect(event.preventDefault).not.toHaveBeenCalled();
    expect(event.stopPropagation).not.toHaveBeenCalled();
    expect(state.openIssue).not.toHaveBeenCalled();
  });
});
