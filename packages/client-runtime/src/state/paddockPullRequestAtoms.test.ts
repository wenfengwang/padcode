import { EnvironmentId, ProjectId, type PullRequestListStatsResult } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";

import { createPaddockPullRequestAtoms } from "./paddockPullRequestAtoms.ts";
import type { PaddockSandboxActivity } from "./paddockSandbox.ts";
import type { EnvironmentQueryStore } from "./queryPersistence.ts";

const agent = EnvironmentId.make("agt_1");
const ref = {
  projectId: ProjectId.make("/home/user/workspace/app"),
  host: "github.com",
  repository: "acme/app",
  number: 42,
};
const cached: PullRequestListStatsResult = {
  stats: [{ ...ref, additions: 12, deletions: 3 }],
};

const asleep: PaddockSandboxActivity = {
  isAwake: () => Promise.resolve(false),
  onAwake: () => () => undefined,
  userAction: () => undefined,
  sawAsleep: () => undefined,
  isAsleep: () => true,
  reportFailure: () => false,
  wakeFailure: () => null,
  subscribe: () => () => undefined,
  lastValue: () => Option.none(),
  keepValue: () => undefined,
  isActive: () => true,
};

function memoryStore(
  saved: ReadonlyArray<readonly [string, string]> = [],
): NonNullable<typeof EnvironmentQueryStore.Service> {
  const rows = new Map(saved.map(([key, payload]) => [`${agent}:${key}`, payload]));
  return {
    load: (environmentId, key) =>
      Effect.sync(() => Option.fromNullishOr(rows.get(`${environmentId}:${key}`))),
    save: (environmentId, key, payload) =>
      Effect.sync(() => void rows.set(`${environmentId}:${key}`, payload)),
  };
}

describe("listStats persistence", () => {
  it("shows the stats saved by an earlier load while the sandbox sleeps, without reading it", async () => {
    const store = memoryStore([
      [
        JSON.stringify(["pull-request-stat", ref.projectId, ref.host, ref.repository, ref.number]),
        JSON.stringify(cached.stats[0]),
      ],
    ]);
    const exec = vi.fn();
    const { pullRequestEnvironment } = createPaddockPullRequestAtoms({
      exec: () => exec,
      sandbox: asleep,
      isActive: () => true,
      sessionsAtom: () => Atom.make(null),
      queryStore: Atom.make(AsyncResult.success(store)),
    });
    const registry = AtomRegistry.make();
    const stats = pullRequestEnvironment.listStats({
      environmentId: agent,
      input: { refs: [ref] },
    });
    const unmount = registry.mount(stats);
    await vi.waitFor(() => expect(AsyncResult.isSuccess(registry.get(stats))).toBe(true));
    expect(AsyncResult.getOrElse(registry.get(stats), () => null)).toEqual(cached);
    expect(exec).not.toHaveBeenCalled();
    unmount();
  });

  it("waits without a cached answer while the sandbox sleeps", async () => {
    const exec = vi.fn();
    const { pullRequestEnvironment } = createPaddockPullRequestAtoms({
      exec: () => exec,
      sandbox: asleep,
      isActive: () => true,
      sessionsAtom: () => Atom.make(null),
      queryStore: Atom.make(AsyncResult.success(memoryStore())),
    });
    const registry = AtomRegistry.make();
    const stats = pullRequestEnvironment.listStats({
      environmentId: agent,
      input: { refs: [ref] },
    });
    const unmount = registry.mount(stats);
    await Promise.resolve();
    expect(AsyncResult.isSuccess(registry.get(stats))).toBe(false);
    expect(exec).not.toHaveBeenCalled();
    unmount();
  });
});
