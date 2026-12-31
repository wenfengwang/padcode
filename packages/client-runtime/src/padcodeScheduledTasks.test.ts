import {
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
import type {
  ScheduledTask,
  ScheduledTaskList,
} from "@t3tools/padcode-api/contract/scheduledTasks";
import { AsyncResult, AtomRegistry } from "effect/reactivity";
import { describe, expect, it } from "vite-plus/test";

import {
  createPadcodeScheduledTasks,
  scheduledTaskInput,
  scheduledTaskView,
  type ScheduledTasksEventsListener,
} from "./padcodeScheduledTasks.ts";
import { draftSessionHarness } from "./paddockSessionConfig.ts";

const AGENTS = [
  { environmentId: "agt_1", agent: { template: { name: "padcode", version: 2, latest: 2 } } },
];

const task = (overrides: Partial<ScheduledTask> = {}): ScheduledTask => ({
  id: "sct_1",
  agentId: "agt_1",
  cwd: "reports",
  sessionId: null,
  title: "Morning report",
  prompt: "Summarize yesterday.",
  enabled: true,
  schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
  newSession: { config: { model: "claude-opus-5-5", effort: "high", permissionMode: "auto" } },
  createdAt: "2026-12-15T00:00:00.000Z",
  updatedAt: "2026-12-15T00:00:00.000Z",
  nextRunAt: "2026-12-16T00:00:00.000Z",
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  ...overrides,
});

const upsert = (overrides: Partial<ScheduledTaskUpsertInput> = {}): ScheduledTaskUpsertInput => ({
  title: "Morning report",
  prompt: "Summarize yesterday.",
  enabled: true,
  schedule: { type: "interval", everyMs: 300_000 },
  projectId: ProjectId.make("/home/user/workspace/reports"),
  workspaceStrategy: { type: "root" },
  modelSelection: {
    instanceId: ProviderInstanceId.make("claude-code"),
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "high" }],
  },
  runtimeMode: "full-access",
  interactionMode: "default",
  ...overrides,
});

const context = { agentId: "agt_1", current: null, newSession: {}, timeZone: "Asia/Tokyo" };

describe("scheduled task views", () => {
  it("shows a Padcode task as the T3 task the screens edit", () => {
    expect(scheduledTaskView(task({ sessionId: "ses_1" }))).toMatchObject({
      id: "sct_1",
      projectId: "/home/user/workspace/reports",
      threadId: "ses_1",
      workspaceStrategy: { type: "root" },
      modelSelection: {
        instanceId: "claude-code",
        model: "claude-opus-5-5",
        options: [{ id: "effort", value: "high" }],
      },
      runtimeMode: "auto",
      schedule: { type: "fixed_time", timeOfDay: "09:00", weekdays: [1, 2, 3, 4, 5] },
    });
    expect(
      scheduledTaskView(task({ newSession: { harness: "codex", config: {} } })).modelSelection,
    ).toEqual({ instanceId: "codex", model: "codex" });
  });

  it("saves a form as the create a new thread from the composer makes", () => {
    expect(
      scheduledTaskInput(upsert(), { ...context, newSession: { harness: "claude-code" } }),
    ).toEqual({
      agentId: "agt_1",
      cwd: "reports",
      sessionId: null,
      title: "Morning report",
      prompt: "Summarize yesterday.",
      enabled: true,
      schedule: { type: "interval", everyMs: 300_000 },
      newSession: {
        harness: "claude-code",
        config: { model: "claude-opus-5-5", effort: "high", permissionMode: "bypass" },
      },
      timeZone: "Asia/Tokyo",
    });
    const harnessDefault = upsert({
      modelSelection: { instanceId: ProviderInstanceId.make("claude-code"), model: "claude-code" },
    });
    expect(scheduledTaskInput(harnessDefault, context)).toMatchObject({
      newSession: { config: { permissionMode: "bypass" } },
    });
  });

  it("keeps the task's thread unless the form names one or clears it", () => {
    const bound = { ...context, current: task({ sessionId: "ses_kept" }) };
    expect(scheduledTaskInput(upsert(), bound)).toMatchObject({ sessionId: "ses_kept" });
    expect(scheduledTaskInput(upsert({ threadId: ThreadId.make("ses_new") }), bound)).toMatchObject(
      { sessionId: "ses_new" },
    );
    expect(scheduledTaskInput(upsert({ unbindThread: true }), bound)).toMatchObject({
      sessionId: null,
    });
  });

  it("round-trips a task through its view", () => {
    const saved = task();
    const view = scheduledTaskView(saved);
    expect(
      scheduledTaskInput(
        upsert({
          schedule: view.schedule as ScheduledTaskUpsertInput["schedule"],
          projectId: view.projectId,
          modelSelection: view.modelSelection,
          runtimeMode: view.runtimeMode,
        }),
        context,
      ),
    ).toMatchObject({
      cwd: saved.cwd,
      schedule: saved.schedule,
      newSession: saved.newSession,
    });
  });

  it("refuses webhooks and worktrees before asking the API", () => {
    expect(
      scheduledTaskInput(upsert({ schedule: { type: "webhook", signature: null } }), context),
    ).toEqual({ error: "Padcode does not run webhook tasks yet." });
    expect(
      scheduledTaskInput(
        upsert({ workspaceStrategy: { type: "worktree", baseRef: "main" } as never }),
        context,
      ),
    ).toEqual({ error: "Padcode runs scheduled tasks in the workspace checkout." });
  });
});

const fakeApi = (initial: ScheduledTaskList) => {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  let list = initial;
  const request = async <A>(path: string, init?: RequestInit): Promise<A> => {
    const method = init?.method ?? "GET";
    const body = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
    calls.push({ method, path, body });
    if (method === "GET") return list as A;
    if (method === "DELETE") return undefined as A;
    if (method === "POST" && path === "/scheduled-tasks") {
      const created = task({ id: "sct_new", title: body.title, agentId: body.agentId });
      list = { ...list, tasks: [...list.tasks, created] };
      return created as A;
    }
    return task({ id: path.split("/")[2]!, title: body?.title ?? "Morning report" }) as A;
  };
  return { calls, request };
};

describe("createPadcodeScheduledTasks", () => {
  const setup = (initial: ScheduledTaskList, agentsLoaded = true) => {
    const registry = AtomRegistry.make();
    const api = fakeApi(initial);
    let listener: ScheduledTasksEventsListener | null = null;
    const tasks = createPadcodeScheduledTasks({
      registry,
      label: "test",
      request: api.request,
      subscribe: (next) => {
        listener = next;
        return () => {
          listener = null;
        };
      },
      newSession: (agentId, modelSelection) =>
        agentsLoaded ? draftSessionHarness(AGENTS, agentId, modelSelection) : null,
    });
    return { registry, api, tasks, listener: () => listener! };
  };
  const agent = EnvironmentId.make("agt_1");

  it("loads the user's tasks, lists each agent's own, and takes the list /events pushes", async () => {
    const { registry, tasks, listener } = setup({
      tasks: [task(), task({ id: "sct_2", agentId: "agt_2" })],
      timeZone: "Asia/Tokyo",
    });
    const stop = tasks.startScheduledTaskSync();
    listener().onLoad();
    await Promise.resolve();
    await Promise.resolve();
    const listed = registry.get(tasks.agentTasksAtom(agent));
    expect(AsyncResult.isSuccess(listed) && listed.value.tasks.map((each) => each.id)).toEqual([
      "sct_1",
    ]);
    expect(AsyncResult.isSuccess(listed) && listed.value.timeZone).toBe("Asia/Tokyo");

    listener().onRun({
      id: "sct_1",
      enabled: false,
      nextRunAt: null,
      lastRunAt: "2026-12-16T00:00:00.000Z",
      lastRunStatus: "failed",
      lastRunError: "The agent no longer exists.",
    });
    const ran = registry.get(tasks.agentTasksAtom(agent));
    expect(AsyncResult.isSuccess(ran) && ran.value.tasks[0]).toMatchObject({
      title: "Morning report",
      prompt: "Summarize yesterday.",
      enabled: false,
      lastRunStatus: "failed",
      lastRunError: "The agent no longer exists.",
    });

    listener().onChange({ tasks: [], timeZone: null });
    const pushed = registry.get(tasks.agentTasksAtom(agent));
    expect(AsyncResult.isSuccess(pushed) && pushed.value).toEqual({ tasks: [] });
    stop();
  });

  it("does not save a task before the user's agents are known", async () => {
    const { api, tasks, listener } = setup({ tasks: [], timeZone: null }, false);
    tasks.startScheduledTaskSync();
    listener().onLoad();
    await Promise.resolve();
    await Promise.resolve();
    const saved = await tasks.save({ environmentId: agent, input: upsert() });
    expect(saved._tag).toBe("Failure");
    expect(api.calls.map(({ method }) => method)).toEqual(["GET"]);
  });

  it("creates, replaces, pauses, runs and deletes through the API and shows each answer", async () => {
    const { registry, api, tasks, listener } = setup({ tasks: [task()], timeZone: null });
    tasks.startScheduledTaskSync();
    listener().onLoad();
    await Promise.resolve();
    await Promise.resolve();

    const created = await tasks.save({ environmentId: agent, input: upsert({ title: "New" }) });
    expect(created._tag).toBe("Success");
    const updated = await tasks.save({
      environmentId: agent,
      input: upsert({ id: ScheduledTaskId.make("sct_1"), title: "Renamed" }),
    });
    expect(updated._tag).toBe("Success");
    const missing = await tasks.save({
      environmentId: agent,
      input: upsert({ id: ScheduledTaskId.make("sct_gone") }),
    });
    expect(missing._tag).toBe("Failure");
    await tasks.setEnabled({ environmentId: agent, input: { id: "sct_1", enabled: false } });
    await tasks.runNow({ environmentId: agent, input: { id: "sct_1" } });
    await tasks.remove({ environmentId: agent, input: { id: "sct_new" } });

    expect(api.calls.map(({ method, path }) => `${method} ${path}`)).toEqual([
      "GET /scheduled-tasks",
      "POST /scheduled-tasks",
      "PUT /scheduled-tasks/sct_1",
      "PATCH /scheduled-tasks/sct_1",
      "POST /scheduled-tasks/sct_1/run",
      "DELETE /scheduled-tasks/sct_new",
    ]);
    expect(api.calls[3]!.body).toEqual({ enabled: false });
    const listed = registry.get(tasks.agentTasksAtom(agent));
    expect(
      AsyncResult.isSuccess(listed) && listed.value.tasks.map((each) => [each.id, each.title]),
    ).toEqual([["sct_1", "Morning report"]]);
  });

  it("starts a task's threads on the harness its model is on", async () => {
    const { api, tasks, listener } = setup({ tasks: [], timeZone: null });
    tasks.startScheduledTaskSync();
    listener().onLoad();
    await Promise.resolve();
    await Promise.resolve();
    await tasks.save({ environmentId: agent, input: upsert() });
    await tasks.save({
      environmentId: agent,
      input: upsert({
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.5" },
      }),
    });
    expect(
      api.calls.flatMap(({ method, body }) =>
        method === "POST" ? [(body as { newSession: unknown }).newSession] : [],
      ),
    ).toEqual([
      { config: { model: "claude-opus-5-5", effort: "high", permissionMode: "bypass" } },
      { harness: "codex", config: { model: "gpt-5.5", permissionMode: "bypass" } },
    ]);
  });

  it("reports a failed load until a later load succeeds", async () => {
    const registry = AtomRegistry.make();
    let fail = true;
    let listener: ScheduledTasksEventsListener | null = null;
    const tasks = createPadcodeScheduledTasks({
      registry,
      label: "test",
      request: async <A>() => {
        if (fail) throw new Error("API down");
        return { tasks: [], timeZone: null } as A;
      },
      subscribe: (next) => {
        listener = next;
        return () => {};
      },
      newSession: () => ({}),
    });
    const stop = tasks.startScheduledTaskSync();
    listener!.onLoad();
    await Promise.resolve();
    await Promise.resolve();
    expect(registry.get(tasks.agentTasksAtom(agent))._tag).toBe("Failure");
    fail = false;
    listener!.onLoad();
    await Promise.resolve();
    await Promise.resolve();
    expect(registry.get(tasks.agentTasksAtom(agent))._tag).toBe("Success");
    stop();
  });
});
