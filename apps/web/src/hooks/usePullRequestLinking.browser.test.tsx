import {
  EnvironmentId,
  ThreadId,
  type ScopedThreadRef,
  type ThreadPullRequestLink,
} from "@t3tools/contracts";
import { pullRequestMetadataKey } from "@t3tools/padcode-api/contract/github";
import { AsyncResult } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { act, render } from "../../test/render";

const state = vi.hoisted(() => ({
  link: vi.fn(),
  unlink: vi.fn(),
  pullRequests: [] as ThreadPullRequestLink[],
}));

vi.mock(import("../state/use-atom-command"), async (original) => {
  const { paddockThreadCommands } = await import("../state/paddockThreadCommands");
  return {
    ...(await original()),
    useAtomCommand: ((command: unknown) =>
      command === paddockThreadCommands.linkPullRequest ? state.link : state.unlink) as never,
  };
});
vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  return {
    ...(await original()),
    environmentServerConfigsAtom: Atom.make(
      () => new Map([[threadRef.environmentId, { environment: { capabilities: {} } }]]),
    ) as never,
  };
});
vi.mock(import("../state/entities"), async (original) => ({
  ...(await original()),
  readThreadShell: (() => ({ pullRequests: state.pullRequests })) as never,
}));

import { usePullRequestLinking } from "./usePullRequestLinking";

const threadRef: ScopedThreadRef = {
  environmentId: EnvironmentId.make("agt_1"),
  threadId: ThreadId.make("ses_1"),
};
const linked: ThreadPullRequestLink = {
  host: "github.com",
  repository: "acme/app",
  number: 7,
  url: "https://github.com/acme/app/pull/7",
  source: "created",
  linkedAt: "2026-12-10T00:00:00.000Z",
  snapshot: null,
  stack: null,
};

async function changeLink(url: string, link: boolean) {
  let linking: ReturnType<typeof usePullRequestLinking> | null = null;
  function Probe() {
    linking = usePullRequestLinking(threadRef.environmentId);
    return null;
  }
  await using _screen = await render(<Probe />);
  await act(() => linking!.changeLink(threadRef, url, link));
}

it("leaves a pull request the thread links as it is, and unlinks it under its own key from any form of its URL", async () => {
  state.link.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.unlink.mockReset().mockResolvedValue(AsyncResult.success(undefined));
  state.pullRequests = [linked];

  await changeLink("https://github.com/acme/app/pull/7/files", true);
  expect(state.link).not.toHaveBeenCalled();

  await changeLink("https://github.com/Acme/App/pull/7#discussion_r1", false);
  expect(state.unlink).toHaveBeenCalledExactlyOnceWith({
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId, key: pullRequestMetadataKey("github.com/acme/app#7") },
  });

  state.pullRequests = [];
  await changeLink("https://github.com/acme/app/pull/7", false);
  expect(state.unlink).toHaveBeenCalledOnce();
  await changeLink("https://github.com/acme/app/pull/7", true);
  expect(state.link).toHaveBeenCalledExactlyOnceWith({
    environmentId: threadRef.environmentId,
    input: { threadId: threadRef.threadId, url: "https://github.com/acme/app/pull/7" },
  });
});
