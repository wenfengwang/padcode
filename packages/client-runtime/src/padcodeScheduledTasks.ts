// @effect-diagnostics globalTimers:off - Task sync runs in web and native clients, outside an Effect runtime.
import {
  type EnvironmentId,
  type ModelSelection,
  ProjectId,
  ProviderInstanceId,
  ScheduledTaskId,
  ThreadId,
  type ScheduledTask as ScheduledTaskView,
  type ScheduledTaskListResult,
  type ScheduledTaskUpsertInput,
} from "@t3tools/contracts";
import type {
  ScheduledTask,
  ScheduledTaskInput,
  ScheduledTaskList,
  ScheduledTaskNewSession,
  ScheduledTaskRun,
} from "@t3tools/padcode-api/contract/scheduledTasks";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom, type AtomRegistry } from "effect/reactivity";
import { mFallback, msg, type M } from "gt-i18n";

import { agentFolderPath, agentSessionCwd } from "./agentFiles.ts";
import type { PadcodeApiRequest } from "./padcodeShares.ts";
import { PADDOCK_EFFORT_OPTION_ID, paddockRuntimeMode } from "./paddockSessions.ts";
import {
  PADCODE_HARNESS,
  paddockModelConfig,
  paddockPermissionMode,
} from "./paddockSessionConfig.ts";
import type { SettledAsyncResult } from "./state/runtime.ts";

/** Why the webhook trigger of a scheduled task cannot be picked for an agent. */
export const WEBHOOK_TASKS_UNAVAILABLE = msg("Padcode does not run webhook tasks yet.");

/** A Padcode task as the T3 task the scheduled-task screens show. */
export function scheduledTaskView(task: ScheduledTask): ScheduledTaskView {
  const harness = task.newSession.harness ?? PADCODE_HARNESS;
  const { model, effort, permissionMode } = task.newSession.config;
  return {
    id: ScheduledTaskId.make(task.id),
    title: task.title,
    prompt: task.prompt,
    enabled: task.enabled,
    schedule: task.schedule,
    projectId: ProjectId.make(agentFolderPath(task.cwd)),
    threadId: task.sessionId === null ? null : ThreadId.make(task.sessionId),
    workspaceStrategy: { type: "root" },
    modelSelection: {
      instanceId: ProviderInstanceId.make(harness),
      model: model ?? harness,
      ...(effort === undefined
        ? {}
        : { options: [{ id: PADDOCK_EFFORT_OPTION_ID, value: effort }] }),
    },
    runtimeMode: paddockRuntimeMode(permissionMode ?? null),
    interactionMode: "default",
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
    nextRunAt: task.nextRunAt,
    lastRunAt: task.lastRunAt,
    lastRunStatus: task.lastRunStatus,
    lastRunError: task.lastRunError,
  };
}

/** An agent's tasks as the T3 list result, with the zone the user's fixed times run in. */
function agentScheduledTaskList(
  list: ScheduledTaskList,
  environmentId: EnvironmentId,
): ScheduledTaskListResult {
  return {
    tasks: list.tasks.filter((task) => task.agentId === environmentId).map(scheduledTaskView),
    ...(list.timeZone === null ? {} : { timeZone: list.timeZone }),
  };
}

/**
 * The save of a T3 task form as a Padcode task, or why it cannot be saved: a new thread is created
 * as a new thread from the composer is, and a thread left out keeps the one the task has.
 */
export function scheduledTaskInput(
  input: ScheduledTaskUpsertInput,
  context: {
    readonly agentId: string;
    readonly current: ScheduledTask | null;
    readonly newSession: Pick<ScheduledTaskNewSession, "harness">;
    readonly timeZone: string;
  },
  resolve: M = mFallback,
): ScheduledTaskInput | { readonly error: string } {
  const { schedule } = input;
  if (schedule.type === "webhook") return { error: resolve(WEBHOOK_TASKS_UNAVAILABLE) };
  if (input.workspaceStrategy.type !== "root") {
    return { error: resolve(msg("Padcode runs scheduled tasks in the workspace checkout.")) };
  }
  const { model, effort } = paddockModelConfig(input.modelSelection);
  return {
    agentId: context.agentId,
    cwd: agentSessionCwd(input.projectId) ?? null,
    sessionId: input.unbindThread ? null : (input.threadId ?? context.current?.sessionId ?? null),
    title: input.title,
    prompt: input.prompt,
    enabled: input.enabled,
    schedule:
      schedule.type === "fixed_time"
        ? {
            type: "fixed_time",
            timeOfDay: schedule.timeOfDay,
            ...(schedule.weekdays === undefined ? {} : { weekdays: schedule.weekdays }),
          }
        : schedule,
    newSession: {
      ...context.newSession,
      config: {
        ...(model === undefined || model === null ? {} : { model }),
        ...(effort === undefined || effort === null ? {} : { effort }),
        permissionMode: paddockPermissionMode(input.runtimeMode),
      },
    },
    timeZone: context.timeZone,
  };
}

/** A command of the scheduled-task screens: the agent the task is on and the command's input. */
export interface ScheduledTaskCommand<I> {
  readonly environmentId: EnvironmentId;
  readonly input: I;
}

/** One subscriber of the app's `/events` stream, reduced to scheduled-task changes. */
export interface ScheduledTasksEventsListener {
  readonly onChange: (list: ScheduledTaskList) => void;
  readonly onRun: (run: ScheduledTaskRun) => void;
  readonly onLoad: () => void;
}

const LOAD_RETRY_MS = 5_000;

const failed = <A>(error: unknown): SettledAsyncResult<A, Error> =>
  AsyncResult.failure(
    Cause.fail(error instanceof Error ? error : new Error(String(error))),
  ) as SettledAsyncResult<A, Error>;

/**
 * The user's scheduled tasks (the Padcode API's `/scheduled-tasks`) kept in an atom: loaded from
 * the API, kept current from `/events` and from each call's answer, and the commands of the
 * scheduled-task screens, which answer as the screens' atom commands do.
 */
export function createPadcodeScheduledTasks(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly label: string;
  readonly request: PadcodeApiRequest;
  readonly subscribe: (listener: ScheduledTasksEventsListener) => () => void;
  /** The create fields a new thread of the agent on this model needs beyond its config; null until known. */
  readonly newSession: (
    agentId: string,
    modelSelection: ModelSelection,
  ) => Pick<ScheduledTaskNewSession, "harness"> | null;
}) {
  const { registry, request } = input;
  const listAtom = Atom.make<AsyncResult.AsyncResult<ScheduledTaskList, Error>>(
    AsyncResult.initial(true),
  ).pipe(Atom.keepAlive, Atom.withLabel(`${input.label}-scheduled-tasks`));
  const agentTasksAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) =>
      AsyncResult.map(get(listAtom), (list) => agentScheduledTaskList(list, environmentId)),
    ).pipe(Atom.withLabel(`${input.label}-scheduled-tasks:${environmentId}`)),
  );

  const current = (): ScheduledTaskList | null => {
    const list = registry.get(listAtom);
    return AsyncResult.isSuccess(list) ? list.value : null;
  };
  const apply = (list: ScheduledTaskList) => registry.set(listAtom, AsyncResult.success(list));
  const applyTask = (task: ScheduledTask) => {
    const list = current();
    if (list === null) return;
    const known = list.tasks.some((entry) => entry.id === task.id);
    apply({
      ...list,
      tasks: known
        ? list.tasks.map((entry) => (entry.id === task.id ? task : entry))
        : [...list.tasks, task],
    });
  };

  const json = (method: string, body: unknown): RequestInit => ({
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const path = (id: string) => `/scheduled-tasks/${encodeURIComponent(id)}`;
  let account = 0;
  const settle = async (call: () => Promise<ScheduledTask>) => {
    const started = account;
    try {
      const task = await call();
      if (account !== started) throw new Error("This account is no longer signed in.");
      applyTask(task);
      return AsyncResult.success(scheduledTaskView(task)) as SettledAsyncResult<
        ScheduledTaskView,
        Error
      >;
    } catch (error) {
      return failed<ScheduledTaskView>(error);
    }
  };

  /** Saves a task form: creates the task, or replaces the one `input.id` names. */
  const save = (target: ScheduledTaskCommand<ScheduledTaskUpsertInput>, resolve: M = mFallback) => {
    const existing =
      target.input.id === undefined
        ? null
        : (current()?.tasks.find((task) => task.id === target.input.id) ?? undefined);
    if (existing === undefined) {
      return Promise.resolve(
        failed<ScheduledTaskView>(resolve(msg("This task no longer exists."))),
      );
    }
    const newSession = input.newSession(target.environmentId, target.input.modelSelection);
    if (newSession === null) {
      return Promise.resolve(
        failed<ScheduledTaskView>(resolve(msg("Your agents are still loading. Try again."))),
      );
    }
    const body = scheduledTaskInput(
      target.input,
      {
        agentId: target.environmentId,
        current: existing,
        newSession,
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      },
      resolve,
    );
    if ("error" in body) return Promise.resolve(failed<ScheduledTaskView>(body.error));
    return settle(() =>
      existing === null
        ? request<ScheduledTask>("/scheduled-tasks", json("POST", body))
        : request<ScheduledTask>(path(existing.id), json("PUT", body)),
    );
  };

  const setEnabled = (
    target: ScheduledTaskCommand<{ readonly id: string; readonly enabled: boolean }>,
  ) =>
    settle(() =>
      request<ScheduledTask>(
        path(target.input.id),
        json("PATCH", { enabled: target.input.enabled }),
      ),
    );

  const runNow = (target: ScheduledTaskCommand<{ readonly id: string }>) =>
    settle(() => request<ScheduledTask>(`${path(target.input.id)}/run`, { method: "POST" }));

  const remove = async (target: ScheduledTaskCommand<{ readonly id: string }>) => {
    try {
      const started = account;
      await request<void>(path(target.input.id), { method: "DELETE" });
      if (account !== started) throw new Error("This account is no longer signed in.");
      const list = current();
      if (list !== null) {
        apply({ ...list, tasks: list.tasks.filter((task) => task.id !== target.input.id) });
      }
      return AsyncResult.success(undefined) as SettledAsyncResult<void, Error>;
    } catch (error) {
      return failed<void>(error);
    }
  };

  /** A webhook URL to rotate: Padcode has no webhook tasks, so there is none. */
  const rotateWebhook = (
    _target: ScheduledTaskCommand<{ readonly id: string }>,
    resolve: M = mFallback,
  ) => Promise.resolve(failed<void>(resolve(WEBHOOK_TASKS_UNAVAILABLE)));

  /** Loads the user's tasks and keeps them current from `/events` until the returned stop runs. */
  const startScheduledTaskSync = (): (() => void) => {
    let stopped = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let loading = 0;
    const load = () => {
      clearTimeout(retry);
      const attempt = ++loading;
      request<ScheduledTaskList>("/scheduled-tasks").then(
        (list) => {
          if (!stopped && attempt === loading) apply(list);
        },
        (error: unknown) => {
          if (stopped || attempt !== loading) return;
          if (current() === null) registry.set(listAtom, failed<ScheduledTaskList>(error));
          retry = setTimeout(load, LOAD_RETRY_MS);
        },
      );
    };
    const unsubscribe = input.subscribe({
      onChange: (list) => {
        loading += 1;
        apply(list);
      },
      onRun: (run) => {
        const list = current();
        if (list === null) return;
        apply({
          ...list,
          tasks: list.tasks.map((task) => (task.id === run.id ? { ...task, ...run } : task)),
        });
      },
      onLoad: load,
    });
    return () => {
      stopped = true;
      account += 1;
      clearTimeout(retry);
      unsubscribe();
      registry.set(listAtom, AsyncResult.initial(true));
    };
  };

  return {
    listAtom,
    agentTasksAtom,
    save,
    setEnabled,
    runNow,
    remove,
    rotateWebhook,
    startScheduledTaskSync,
  };
}
