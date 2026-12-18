import { useAtomValue } from "@effect/atom-react";
import { draftSessionHarness } from "@t3tools/client-runtime/paddock-session-config";
import { createPadcodeScheduledTasks } from "@t3tools/client-runtime/padcode-scheduled-tasks";
import type { EnvironmentId, ScheduledTaskListResult } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult } from "effect/reactivity";

import { padcodeRequest } from "../padcodeApi";
import { subscribePadcodeEvents } from "../padcodeEvents";
import { agentDirectoryAtom } from "./agents";
import { appAtomRegistry } from "./atom-registry";

const scheduledTasks = createPadcodeScheduledTasks({
  registry: appAtomRegistry,
  label: "mobile",
  request: padcodeRequest,
  subscribe: ({ onChange, onRun, onLoad }) =>
    subscribePadcodeEvents({
      onEvent: (event) => {
        if (event.type === "scheduledTasks.changed") onChange(event.list);
        if (event.type === "scheduledTasks.run") onRun(event.run);
      },
      onLoad,
    }),
  newSession: (agentId, modelSelection) => {
    const agents = appAtomRegistry.get(agentDirectoryAtom);
    return AsyncResult.isSuccess(agents)
      ? draftSessionHarness(agents.value, agentId, modelSelection)
      : null;
  },
});

export const {
  save: saveScheduledTask,
  setEnabled: setScheduledTaskEnabled,
  runNow: runScheduledTaskNow,
  remove: deleteScheduledTask,
  rotateWebhook: rotateScheduledTaskWebhook,
  startScheduledTaskSync,
} = scheduledTasks;

/** The agent's scheduled tasks: null while they load, and why they could not be read. */
export function useAgentScheduledTasks(environmentId: EnvironmentId): {
  readonly data: ScheduledTaskListResult | null;
  readonly error: string | null;
} {
  const result = useAtomValue(scheduledTasks.agentTasksAtom(environmentId));
  const failure = AsyncResult.isFailure(result) ? Cause.squash(result.cause) : null;
  return {
    data: AsyncResult.getOrElse(result, () => null),
    error: failure === null ? null : failure instanceof Error ? failure.message : String(failure),
  };
}
