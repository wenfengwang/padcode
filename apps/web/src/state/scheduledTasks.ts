import { draftSessionHarness } from "@t3tools/client-runtime/paddock-session-config";
import { createPadcodeScheduledTasks } from "@t3tools/client-runtime/padcode-scheduled-tasks";
import { AsyncResult } from "effect/reactivity";

import { padcodeRequest } from "../padcodeApi";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { agentDirectoryAtom, subscribeServerEvents } from "./agents";

const scheduledTasks = createPadcodeScheduledTasks({
  registry: appAtomRegistry,
  label: "web",
  request: padcodeRequest,
  subscribe: ({ onChange, onRun, onLoad }) =>
    subscribeServerEvents({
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
  agentTasksAtom: scheduledTasksAtom,
  save: saveScheduledTask,
  setEnabled: setScheduledTaskEnabled,
  runNow: runScheduledTaskNow,
  remove: deleteScheduledTask,
  rotateWebhook: rotateScheduledTaskWebhook,
  startScheduledTaskSync,
} = scheduledTasks;
