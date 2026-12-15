import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { NewThreadLink } from "@t3tools/shared/promptLinks";
import { describe, expect, it } from "vite-plus/test";

import { decideNewThreadLink } from "./newThreadLinkDecision";

const repository = { owner: "effect-ts", name: "effect" };
const prompt = { text: "look", hiddenCharacters: 0 };
const scratchLink: NewThreadLink = {
  kind: "new",
  prompt,
  repository: null,
  provider: null,
  model: null,
};
const repositoryLink: NewThreadLink = { ...scratchLink, repository };
const pullRequestLink: NewThreadLink = {
  kind: "pull-request",
  pullRequest: { ...repository, number: 9339 },
  prompt: null,
};
const thread = { environmentId: EnvironmentId.make("agt_a"), id: ThreadId.make("ses_1") };
const project = { id: "effect" };
// One agent's session list keeps failing, so neither its own nor every list is read in full.
const unread = {
  localPullRequestThread: undefined,
  repositoryProjects: [],
  serverPullRequestThread: null,
  repositoryAgentsRead: false,
  allAgentsRead: false,
} as const;

describe("decideNewThreadLink", () => {
  it("opens a scratch link while an agent's list keeps failing", () => {
    expect(decideNewThreadLink({ ...unread, link: scratchLink })).toEqual({ kind: "scratch" });
  });

  it("opens a pull request's thread found locally while an agent's list keeps failing", () => {
    expect(
      decideNewThreadLink({ ...unread, link: pullRequestLink, localPullRequestThread: thread }),
    ).toEqual({ kind: "thread", thread });
  });

  it("opens a draft in a project found locally while an agent's list keeps failing", () => {
    expect(
      decideNewThreadLink({ ...unread, link: repositoryLink, repositoryProjects: [project] }),
    ).toEqual({ kind: "draft", project });
  });

  it("says a repository is missing only once every agent's list is read", () => {
    expect(decideNewThreadLink({ ...unread, link: repositoryLink })).toBeNull();
    expect(decideNewThreadLink({ ...unread, link: repositoryLink, allAgentsRead: true })).toEqual({
      kind: "missing-repository",
      repository,
    });
  });

  it("offers a pull request checkout only once its project's agents are read and the server answered", () => {
    const known = { ...unread, link: pullRequestLink, repositoryProjects: [project] };
    expect(decideNewThreadLink(known)).toBeNull();
    expect(
      decideNewThreadLink({
        ...known,
        repositoryAgentsRead: true,
        serverPullRequestThread: undefined,
      }),
    ).toBeNull();
    expect(decideNewThreadLink({ ...known, repositoryAgentsRead: true })).toEqual({
      kind: "pull-request-checkout",
      project,
    });
    expect(
      decideNewThreadLink({
        ...known,
        repositoryAgentsRead: true,
        serverPullRequestThread: thread,
      }),
    ).toEqual({ kind: "thread", thread });
  });
});
