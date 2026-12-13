import {
  createPaddockSandboxActivity,
  type SandboxWakeFailure,
} from "@t3tools/client-runtime/state/paddock-sandbox";
import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useSyncExternalStore } from "react";

import { getDocumentActivity } from "../lib/documentActivity";
import { readPaddockClient } from "./paddockClient";

export const sandboxActivity = createPaddockSandboxActivity(
  readPaddockClient,
  () => getDocumentActivity().visible,
);

export function useSandboxUserAction(environmentIds: ReadonlyArray<EnvironmentId>): void {
  const key = environmentIds.join(" ");
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening this view is the user's action on these agents' sandboxes
  useEffect(() => {
    for (const environmentId of key.split(" ")) {
      if (environmentId !== "") sandboxActivity.userAction(environmentId as EnvironmentId);
    }
  }, [key]);
}

export function useSandboxAsleep(environmentId: EnvironmentId | null): boolean {
  return useSyncExternalStore(sandboxActivity.subscribe, () =>
    environmentId === null ? false : sandboxActivity.isAsleep(environmentId),
  );
}

export function useSandboxWakeFailure(
  environmentId: EnvironmentId | null,
): SandboxWakeFailure | null {
  return useSyncExternalStore(sandboxActivity.subscribe, () =>
    environmentId === null ? null : sandboxActivity.wakeFailure(environmentId),
  );
}
