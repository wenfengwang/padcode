import type { PullRequestStatus } from "@t3tools/padcode-api/contract/github";
import type { UserEvent } from "@t3tools/padcode-api/contract/events";
import { AtomRegistry } from "effect/reactivity";
import { beforeEach, expect, it, vi } from "vite-plus/test";

const events = vi.hoisted(() => ({
  listener: null as null | {
    readonly onEvent?: (event: UserEvent) => void;
    readonly onLoad?: () => void;
  },
  unsubscribe: vi.fn(),
  statuses: vi.fn(),
  gitHubStatus: vi.fn(),
}));

vi.mock("../padcodeEvents", () => ({
  subscribePadcodeEvents: (listener: typeof events.listener) => {
    events.listener = listener;
    return events.unsubscribe;
  },
}));
vi.mock("../padcodeApi", () => ({
  fetchGitHubStatus: events.gitHubStatus,
  fetchPullRequestStatuses: events.statuses,
  toPadcodeApiError: (cause: unknown) => cause,
}));

import { gitHubStatusAtom, pullRequestStatusesAtom } from "./github";

const status = (sessionId: string, number: number): PullRequestStatus => ({
  sessionId,
  agentId: "agt_1",
  url: `https://github.com/acme/app/pull/${number}`,
  repository: "acme/app",
  number,
  title: `Change ${number}`,
  state: "open",
  draft: false,
  headBranch: `change-${number}`,
  baseBranch: "main",
  checks: null,
  review: null,
  mergeable: "unknown",
  updatedAt: null,
  closedAt: null,
  syncedAt: "2026-12-09T00:00:00.000Z",
});

beforeEach(() => {
  events.listener = null;
  events.unsubscribe.mockReset();
  events.statuses.mockReset();
  events.gitHubStatus.mockReset();
});

it("loads the tracked pull requests and follows their status events", async () => {
  events.statuses.mockResolvedValue([status("ses_1", 1)]);
  events.gitHubStatus.mockResolvedValue({
    enabled: true,
    connected: true,
    login: "octo",
    needsReconnect: false,
  });
  const registry = AtomRegistry.make();
  const release = registry.mount(pullRequestStatusesAtom);
  expect(registry.get(pullRequestStatusesAtom).size).toBe(0);

  events.listener?.onLoad?.();
  await vi.waitFor(() =>
    expect(registry.get(pullRequestStatusesAtom).get("ses_1")?.[0]?.number).toBe(1),
  );

  events.listener?.onEvent?.({ type: "github.pr.status", pullRequest: status("ses_2", 2) });
  expect([...registry.get(pullRequestStatusesAtom).keys()]).toEqual(["ses_1", "ses_2"]);

  events.listener?.onEvent?.({
    type: "github.pr.removed",
    sessionId: "ses_1",
    url: "https://github.com/acme/app/pull/1",
  });
  expect([...registry.get(pullRequestStatusesAtom).keys()]).toEqual(["ses_2"]);

  registry.get(gitHubStatusAtom);
  const reads = events.gitHubStatus.mock.calls.length;
  events.listener?.onEvent?.({
    type: "github.changed",
    github: { enabled: true, connected: false, login: null, needsReconnect: false },
  });
  registry.get(gitHubStatusAtom);
  expect(events.gitHubStatus.mock.calls.length).toBe(reads + 1);

  release();
  await vi.waitFor(() => expect(events.unsubscribe).toHaveBeenCalledOnce());
});
