import { type ExecRequest, type ExecResult, PaddockError } from "@paddockai/client";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { pullRequestMetadataKey } from "@t3tools/padcode-api/contract/github";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { createAgentDirectory, type ListedAgent } from "../agents/directory.ts";
import {
  backgroundRead,
  createPaddockSandboxActivity,
  execInAwakeSandbox,
  type SandboxState,
} from "./paddockSandbox.ts";
import { createPaddockTerminalAtoms } from "./paddockTerminal.ts";
import { createPaddockVcsAtoms, gitEffect, linkCreatedPullRequest } from "./paddockVcs.ts";
import { runAtomCommand } from "./runtime.ts";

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
      pushInAgent: vi.fn(),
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

describe("an agent's page with four workspaces", () => {
  const AGENT = EnvironmentId.make("agt_four");
  const WORKSPACES = ["a", "b", "c", "d"].map((name) => `/home/user/workspace/${name}`);
  const now = () => vi.getMockedSystemTime()!.getTime();

  function agentPage(initial: SandboxState) {
    vi.useFakeTimers({ now: 0 });
    const agent = { state: initial, listed: true, held: false };
    const listings: number[] = [];
    const execs: Array<{ readonly at: number; readonly command: ReadonlyArray<string> }> = [];
    const terminalLists: number[] = [];
    const running = { now: 0, most: 0 };
    const answers: Array<() => void> = [];
    const fetchAgents = async (): Promise<ReadonlyArray<ListedAgent>> => {
      listings.push(now());
      return agent.listed
        ? [
            {
              id: AGENT,
              metadata: {},
              grants: [],
              sandbox: { state: agent.state },
            } as unknown as ListedAgent,
          ]
        : [];
    };
    const sandbox = createPaddockSandboxActivity({ readAgents: fetchAgents });
    const directory = createAgentDirectory({ toError: String, sandbox, label: "agent-page" });
    const exec = (request: ExecRequest) =>
      execInAwakeSandbox(sandbox, AGENT, async (): Promise<ExecResult> => {
        execs.push({ at: now(), command: request.command });
        running.now += 1;
        running.most = Math.max(running.most, running.now);
        try {
          if (agent.held) await new Promise<void>((resolve) => answers.push(resolve));
          if (!agent.listed) throw { status: 404, code: "not_found", message: "Not found" };
          return {
            exitCode: 0,
            signal: null,
            stdout: "",
            stderr: "",
            truncated: false,
            durationMs: 1,
          };
        } finally {
          running.now -= 1;
        }
      });
    const answer = () => {
      for (const resolve of answers.splice(0)) resolve();
    };
    const vcs = createPaddockVcsAtoms({
      exec: () => exec,
      sandbox,
      pushInAgent: vi.fn(),
      paddockClient: () => ({}) as never,
      gitHubStatusAtom: Atom.make(AsyncResult.success({ connected: false, needsReconnect: false })),
      isActive: () => true,
      subscribeWake: () => () => {},
      commitIdentity: () => undefined,
    });
    const terminals = createPaddockTerminalAtoms(
      () =>
        ({
          agent: () => ({
            terminals: {
              list: async () => {
                terminalLists.push(now());
                if (!agent.listed) {
                  throw new PaddockError({
                    status: 404,
                    code: "not_found",
                    message: "no such agent",
                  });
                }
                return [];
              },
            },
          }),
        }) as never,
      sandbox,
    );
    const workspaceRead = Atom.family((key: string) => {
      const cwd = key.split(" ")[1]!;
      return Atom.make((get) =>
        backgroundRead(
          sandbox,
          get,
          AGENT,
          key,
          gitEffect("repository", cwd, () => exec({ command: ["sh"], cwd })),
        ),
      );
    });
    const registry = AtomRegistry.make();
    const open = () => [
      registry.mount(directory.agentDirectoryAtom),
      registry.mount(directory.agentSandboxStatusAtom(AGENT)),
      registry.mount(terminals.metadata({ environmentId: AGENT, input: null })),
      ...WORKSPACES.flatMap((cwd) => [
        registry.mount(vcs.vcsEnvironment.status({ environmentId: AGENT, input: { cwd } })),
        registry.mount(vcs.vcsEnvironment.branch({ environmentId: AGENT, input: { cwd } })),
        registry.mount(workspaceRead(`repository ${cwd}`)),
        registry.mount(workspaceRead(`favicon ${cwd}`)),
      ]),
    ];
    return {
      agent,
      answer,
      sandbox,
      directory,
      vcs,
      registry,
      listings,
      execs,
      terminalLists,
      running,
      open,
    };
  }

  it("drains the reads that waited for a wake four at a time, while a user's command runs at once", async () => {
    const page = agentPage("sleeping");
    page.agent.held = true;
    const stops = page.open();
    await vi.advanceTimersByTimeAsync(5_000);
    expect(page.execs).toEqual([]);

    page.sandbox.observe(AGENT, "awake");
    await vi.advanceTimersByTimeAsync(0);
    expect(page.execs).toHaveLength(4);
    const pull = runAtomCommand(page.registry, page.vcs.vcsEnvironment.pull, {
      environmentId: AGENT,
      input: { cwd: WORKSPACES[0]! },
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(page.execs).toHaveLength(5);
    expect(page.running.now).toBe(5);

    while (page.running.now > 0) {
      page.answer();
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(AsyncResult.isSuccess(await pull)).toBe(true);
    expect(page.execs.length).toBeGreaterThanOrEqual(1 + WORKSPACES.length * 4);
    expect(page.running.most).toBe(5);
    for (const stop of stops) stop();
  });

  it("stops reading a deleted agent at its first 404, and drops it within a minute", async () => {
    const page = agentPage("awake");
    const stops = page.open();
    await vi.advanceTimersByTimeAsync(125_000);
    const deletedAt = now();
    page.agent.listed = false;
    const since = (times: ReadonlyArray<number>) =>
      times.filter((time) => time > deletedAt).map((time) => time - deletedAt);

    await vi.advanceTimersByTimeAsync(60_000);
    expect(AsyncResult.getOrThrow(page.registry.get(page.directory.agentDirectoryAtom))).toEqual(
      [],
    );
    expect(page.registry.get(page.directory.agentSandboxStatusAtom(AGENT))).toBeNull();
    expect(page.sandbox.status(AGENT)).toEqual({ state: "unknown" });

    await vi.advanceTimersByTimeAsync(10 * 60_000);
    const execs = since(page.execs.map((exec) => exec.at));
    expect(execs.length).toBeLessThanOrEqual(WORKSPACES.length);
    expect(Math.max(...execs)).toBeLessThan(15_000);
    expect(since(page.terminalLists).length).toBeLessThanOrEqual(1);
    const listings = page.listings;
    expect(
      Math.min(...listings.slice(1).map((time, index) => time - listings[index]!)),
    ).toBeGreaterThanOrEqual(60_000);
    for (const stop of stops) stop();
  });
});
