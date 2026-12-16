import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { pullRequestMetadataKey } from "@t3tools/padcode-api/contract/github";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createAgentDirectory, type ListedAgent } from "../agents/directory.ts";
import { createPaddockSandboxActivity, type SandboxState } from "./paddockSandbox.ts";
import { createPaddockVcsAtoms, linkCreatedPullRequest } from "./paddockVcs.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("linkCreatedPullRequest", () => {
  it("links the pull request an app action opened as one the thread created", async () => {
    const update = vi.fn((_patch: unknown) => Promise.resolve({}));
    const session = vi.fn((_id: string) => ({ update }));
    await linkCreatedPullRequest(
      { session } as never,
      ThreadId.make("ses_1"),
      "https://github.com/acme/app/pull/7",
    );
    await linkCreatedPullRequest({ session } as never, ThreadId.make("ses_1"), "not a link");
    expect(session.mock.calls).toEqual([["ses_1"]]);
    expect(update.mock.calls).toEqual([
      [
        {
          metadata: {
            [pullRequestMetadataKey("github.com/acme/app#7")]: {
              url: "https://github.com/acme/app/pull/7",
              source: "created",
              linkedAt: expect.any(String),
            },
          },
        },
      ],
    ]);
  });
});

describe("a thread page's reads of every agent's state", () => {
  const AGENT = EnvironmentId.make("agt_page");

  function threadPage(initial: SandboxState) {
    vi.useFakeTimers();
    const sandboxState = { value: initial };
    const listings: number[] = [];
    const execs: number[] = [];
    const fetchAgents = async (): Promise<ReadonlyArray<ListedAgent>> => {
      listings.push(vi.getMockedSystemTime()!.getTime());
      return [
        {
          id: AGENT,
          metadata: {},
          grants: [],
          sandbox: { state: sandboxState.value },
        } as unknown as ListedAgent,
      ];
    };
    const sandbox = createPaddockSandboxActivity({ readAgents: fetchAgents });
    const directory = createAgentDirectory({
      fetchAgents,
      toError: String,
      sandbox,
      label: "page",
    });
    const vcs = createPaddockVcsAtoms({
      exec: () => async () => {
        execs.push(vi.getMockedSystemTime()!.getTime());
        return {
          exitCode: 0,
          signal: null,
          stdout: "",
          stderr: "",
          truncated: false,
          durationMs: 1,
        } as never;
      },
      sandbox,
      paddockClient: () => ({}) as never,
      gitHubStatusAtom: Atom.make(AsyncResult.success({ connected: false, needsReconnect: false })),
      isActive: () => true,
      subscribeWake: () => () => {},
      commitIdentity: () => undefined,
    });
    const registry = AtomRegistry.make();
    const open = () => [
      registry.mount(directory.agentDirectoryAtom),
      registry.mount(vcs.vcsEnvironment.status({ environmentId: AGENT, input: { cwd: "/w" } })),
      registry.mount(directory.agentSandboxStatusAtom(AGENT)),
    ];
    return { sandboxState, sandbox, listings, execs, open };
  }

  const gaps = (times: ReadonlyArray<number>) =>
    times.slice(1).map((time, index) => time - times[index]!);

  it("polls git status every 15 s on an awake sandbox and reads the states at most once a minute", async () => {
    const page = threadPage("awake");
    const stops = page.open();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(page.listings.length).toBeLessThanOrEqual(6);
    expect(Math.min(...gaps(page.listings))).toBeGreaterThanOrEqual(60_000);
    expect(page.execs.length).toBeGreaterThanOrEqual(5 * 4);
    for (const stop of stops) stop();
  });

  it("shows the sandbox awake as soon as a git status the user's action let run answers, with no extra read", async () => {
    const page = threadPage("sleeping");
    const stops = page.open();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(page.sandbox.status(AGENT)).toEqual({ state: "asleep" });
    expect(page.execs).toEqual([]);
    const listings = page.listings.length;

    page.sandbox.userAction(AGENT);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(page.execs.length).toBeGreaterThan(0);
    expect(page.sandbox.status(AGENT)).toEqual({ state: "awake" });
    expect(page.listings.length).toBe(listings);
    for (const stop of stops) stop();
  });

  it("runs no git status on a sleeping sandbox, and reads the states at most once a minute", async () => {
    const page = threadPage("sleeping");
    const stops = page.open();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(page.execs).toEqual([]);
    expect(page.listings.length).toBeLessThanOrEqual(6);
    expect(Math.min(...gaps(page.listings))).toBeGreaterThanOrEqual(60_000);

    page.sandboxState.value = "awake";
    await vi.advanceTimersByTimeAsync(75_000);
    expect(page.execs.length).toBeGreaterThan(0);
    for (const stop of stops) stop();
  });
});
