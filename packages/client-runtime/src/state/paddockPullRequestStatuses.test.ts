import { AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import type { PaddockPullRequestStatus } from "../paddockSessions.ts";
import {
  createPaddockPullRequestStatuses,
  type PullRequestStatusListener,
} from "./paddockPullRequestStatuses.ts";

function status(sessionId: string, title: string, number = 1): PaddockPullRequestStatus {
  return {
    sessionId,
    url: `https://github.com/acme/widgets/pull/${number}`,
    title,
    state: "open",
    draft: false,
    headBranch: "feature",
    baseBranch: "main",
    checks: null,
    review: null,
    mergeable: "unknown",
    updatedAt: null,
    closedAt: null,
    syncedAt: "2026-12-10T12:00:00.000Z",
  };
}

function deferred<A>() {
  let resolve: (value: A) => void = () => undefined;
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function setup() {
  const reads: Array<ReturnType<typeof deferred<ReadonlyArray<PaddockPullRequestStatus>>>> = [];
  let listener: PullRequestStatusListener<PaddockPullRequestStatus> | null = null;
  const atom = createPaddockPullRequestStatuses({
    fetchStatuses: () => {
      const read = deferred<ReadonlyArray<PaddockPullRequestStatus>>();
      reads.push(read);
      return read.promise;
    },
    subscribe: (next) => {
      listener = next;
      return () => undefined;
    },
    label: "test:pull-request-statuses",
  });
  const registry = AtomRegistry.make();
  const unmount = registry.mount(atom);
  return {
    reads,
    listener: () => listener!,
    titles: () =>
      new Map(
        [...registry.get(atom)].map(([id, value]) => [id, value.map((entry) => entry.title)]),
      ),
    unmount,
  };
}

describe("createPaddockPullRequestStatuses", () => {
  it("reads the statuses on each load and keeps each pull request current from the pushes", async () => {
    const statuses = setup();
    expect(statuses.titles()).toEqual(new Map());
    statuses.listener().onLoad();
    statuses.reads[0]!.resolve([
      status("ses_1", "First"),
      status("ses_1", "Its other", 2),
      status("ses_2", "Second"),
    ]);
    await statuses.reads[0]!.promise;
    expect(statuses.titles()).toEqual(
      new Map([
        ["ses_1", ["First", "Its other"]],
        ["ses_2", ["Second"]],
      ]),
    );
    statuses.listener().onStatus(status("ses_1", "Renamed"));
    statuses.listener().onRemoved("ses_1", "https://github.com/acme/widgets/pull/2/files");
    statuses.listener().onRemoved("ses_2", "https://github.com/acme/widgets/pull/1");
    statuses.listener().onRemoved("ses_unknown", "https://github.com/acme/widgets/pull/1");
    expect(statuses.titles()).toEqual(new Map([["ses_1", ["Renamed"]]]));
    statuses.unmount();
  });

  it("keeps the answer of the latest load when an earlier one answers last", async () => {
    const statuses = setup();
    statuses.listener().onLoad();
    statuses.listener().onLoad();
    statuses.reads[1]!.resolve([status("ses_1", "Latest")]);
    await statuses.reads[1]!.promise;
    statuses.reads[0]!.resolve([status("ses_1", "Stale")]);
    await statuses.reads[0]!.promise;
    expect(statuses.titles()).toEqual(new Map([["ses_1", ["Latest"]]]));
    statuses.unmount();
  });
});
